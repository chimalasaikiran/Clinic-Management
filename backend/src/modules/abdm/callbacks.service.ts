import { Injectable, Logger } from '@nestjs/common'
import { PrismaService } from '../../database/prisma.service'
import { isUniqueViolation } from '../../database/prisma-errors'
import { callbackError, CallbackHeaders, inspectCallback } from './abdm.logic'
import { AbdmGateway } from './gateway.client'
import { sealJson } from './sealed'

export interface CallbackOutcome {
  status: 202 | 400 | 401 | 403 | 404 | 503
  code?: string
}

// Our call states a callback may answer. "unknown" is included: a call that timed out may still have reached ABDM.
const ANSWERABLE = ['sending', 'accepted', 'timed_out', 'unknown'] as const

// Receives every call ABDM makes to our bridge. It only checks, stores and acknowledges: the work a callback asks for
// is done afterwards by the worker, because ABDM drops deliveries that are not acknowledged quickly.
@Injectable()
export class AbdmCallbacksService {
  private readonly logger = new Logger('AbdmCallbacks')

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
  ) {}

  async receive(path: string, headers: CallbackHeaders & { names: string[] }, body: unknown): Promise<CallbackOutcome> {
    const { configured, key } = this.gateway.settings
    if (!configured || !key) return { status: 503, code: 'ABDM_NOT_CONFIGURED' }

    // Rejections are logged with the path and header names only; nothing from a refused delivery is stored.
    const drop = (outcome: CallbackOutcome, reason: string) => {
      this.logger.warn({ path, reason, code: outcome.code, headerNames: headers.names }, 'ABDM callback refused')
      return outcome
    }

    const shape = inspectCallback(path, headers, body)
    if ('reason' in shape) return drop({ status: shape.status, code: shape.code }, shape.reason)

    // Check 3: the facility named in the headers is one of ours and holds the role this path is for. A shared bridge
    // can receive deliveries meant for other integrators; storing or answering one would act on someone else's data.
    const facility = await this.prisma.abdmFacility.findUnique({ where: { facilityId: shape.facilityId }, select: { orgId: true, branchId: true, facilityId: true, hipEnabled: true, hiuEnabled: true } })
    if (!facility || !(shape.role === 'hip' ? facility.hipEnabled : facility.hiuEnabled)) {
      return drop({ status: 403, code: 'CALLBACK_NOT_OURS' }, `facility is not one of ours as ${shape.role.toUpperCase()}`)
    }

    // ABDM redelivers with the same REQUEST-ID: acknowledge again, do nothing twice.
    if (await this.prisma.abdmCallback.findUnique({ where: { requestId: shape.requestId }, select: { id: true } })) return { status: 202, code: 'DUPLICATE' }

    // Check 2: an answer must answer a call we made for this organisation and facility, and not one already answered.
    let transaction: { id: string } | null = null
    if (shape.answers) {
      transaction = await this.prisma.abdmTransaction.findFirst({
        where: {
          orgId: facility.orgId,
          status: { in: [...ANSWERABLE] },
          OR: [{ requestId: shape.answers }, { previousRequestIds: { has: shape.answers } }],
          AND: [{ OR: [{ facilityId: null }, { facilityId: facility.facilityId }] }],
        },
        select: { id: true },
      })
      if (!transaction) return drop({ status: 403, code: 'CALLBACK_UNMATCHED' }, 'answers no open call of ours')
    }

    const error = callbackError(body)
    const now = new Date()
    try {
      await this.prisma.transaction(async (tx) => {
        await tx.abdmCallback.create({
          data: {
            orgId: facility.orgId,
            branchId: facility.branchId,
            facilityId: facility.facilityId,
            requestId: shape.requestId,
            path,
            transactionId: transaction?.id ?? null,
            headerNames: headers.names,
            body: sealJson(key, body),
          },
        })
        if (transaction) {
          await tx.abdmTransaction.updateMany({
            where: { id: transaction.id, status: { in: [...ANSWERABLE] } },
            data: error
              ? { status: 'failed', failedAt: now, errorCode: error.code ?? 'ABDM_ERROR', errorMessage: error.message ?? 'ABDM answered with an error.' }
              : { status: 'completed', completedAt: now, errorCode: null, errorMessage: null },
          })
        }
      })
    } catch (failure) {
      // Two deliveries of the same callback raced: the other one stored it.
      if (isUniqueViolation(failure)) return { status: 202, code: 'DUPLICATE' }
      throw failure
    }
    return { status: 202 }
  }
}
