import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'
import { PrismaService } from '../../database/prisma.service'
import { AbdmError, clip, retryAt } from './abdm.logic'
import { AbdmCallbackHandlers } from './callback-handlers'
import { AbdmGateway } from './gateway.client'
import { openJson } from './sealed'
import { AbdmTransactionsService } from './transactions.service'

const POLL_MS = 3_000
const BATCH = 10
// A call left "sending" this long belonged to a process that stopped mid-call: whether ABDM got it is unknown.
const STUCK_MS = 10 * 60_000
// ABDM answers most calls within seconds. An accepted call with no answer after this long is shown as timed out.
const CALLBACK_WAIT_MS = 15 * 60_000
const PURGE_EVERY_MS = 60 * 60_000

export interface RunResult {
  sent: number
  callbacks: number
}

// Sends queued ABDM calls and works through accepted callbacks. Rows are claimed with FOR UPDATE SKIP LOCKED, so
// several API instances can run it without sending a call twice. Turned off with ABDM_WORKER=false (the tests call
// runOnce themselves).
@Injectable()
export class AbdmWorker implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('AbdmWorker')
  private timer: NodeJS.Timeout | null = null
  private running = false
  private lastPurge = 0

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
    private readonly transactions: AbdmTransactionsService,
    private readonly handlers: AbdmCallbackHandlers,
  ) {}

  onModuleInit() {
    const { workerEnabled, configured, key } = this.gateway.settings
    if (!workerEnabled || !configured || !key) return
    this.timer = setInterval(() => void this.tick(), POLL_MS)
    this.timer.unref()
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer)
  }

  private async tick() {
    if (this.running) return
    this.running = true
    try {
      await this.runOnce()
      if (Date.now() - this.lastPurge > PURGE_EVERY_MS) {
        await this.purge()
        this.lastPurge = Date.now()
      }
    } catch (error) {
      this.logger.error({ err: error }, 'ABDM worker run failed')
    } finally {
      this.running = false
    }
  }

  async runOnce(now = new Date()): Promise<RunResult> {
    await this.prisma.$executeRaw`
      update abdm_transactions set status = 'unknown', error_code = 'INTERRUPTED',
        error_message = 'Sending was interrupted; ABDM may or may not have received this call.', updated_at = now()
      where status = 'sending' and next_attempt_at < ${new Date(now.getTime() - STUCK_MS)}`
    await this.prisma.$executeRaw`
      update abdm_transactions set status = 'timed_out', error_code = 'NO_CALLBACK',
        error_message = 'ABDM accepted this call but its answer never arrived.', updated_at = now()
      where status = 'accepted' and expects_callback and accepted_at < ${new Date(now.getTime() - CALLBACK_WAIT_MS)}`

    const claimed = await this.prisma.$queryRaw<Array<{ id: string }>>`
      update abdm_transactions set status = 'sending', attempts = attempts + 1, next_attempt_at = now(), updated_at = now()
      where id in (
        select id from abdm_transactions where status = 'queued' and next_attempt_at <= now()
        order by next_attempt_at limit ${BATCH} for update skip locked
      )
      returning id`
    for (const { id } of claimed) await this.deliver(id)

    await this.prisma.$executeRaw`
      update abdm_callbacks set status = 'received', claimed_at = null
      where status = 'processing' and claimed_at < ${new Date(now.getTime() - STUCK_MS)}`
    const callbacks = await this.prisma.$queryRaw<Array<{ id: string }>>`
      update abdm_callbacks set status = 'processing', claimed_at = now()
      where id in (
        select id from abdm_callbacks where status = 'received'
        order by received_at limit ${BATCH} for update skip locked
      )
      returning id`
    for (const { id } of callbacks) await this.process(id)

    return { sent: claimed.length, callbacks: callbacks.length }
  }

  private async deliver(id: string) {
    const row = await this.prisma.abdmTransaction.findUniqueOrThrow({
      where: { id },
      select: { id: true, requestId: true, method: true, path: true, payload: true, attempts: true, expectsCallback: true },
    })
    const now = new Date()
    let data
    if (!row.payload) {
      data = { status: 'failed' as const, failedAt: now, errorCode: 'ABDM_BODY_EXPIRED', errorMessage: 'The request was no longer held, so it could not be sent.' }
    } else {
      try {
        const request = this.transactions.openPayload(row.payload)
        const response = await this.gateway.send({ method: row.method as 'POST', path: row.path, requestId: row.requestId, body: request.body, headers: request.headers })
        // 202 means received, not done: the outcome arrives on a callback when the call expects one.
        data = row.expectsCallback
          ? { status: 'accepted' as const, acceptedAt: now, httpStatus: response.status, errorCode: null, errorMessage: null }
          : { status: 'completed' as const, acceptedAt: now, completedAt: now, httpStatus: response.status, errorCode: null, errorMessage: null }
      } catch (error) {
        if (!(error instanceof AbdmError)) throw error
        const failed = { status: 'failed' as const, failedAt: now, httpStatus: error.httpStatus, errorCode: error.code, errorMessage: clip(error.message) }
        if (error.kind === 'retryable') {
          const retry = retryAt(row.attempts, now)
          data = retry ? { status: 'queued' as const, nextAttemptAt: retry, httpStatus: error.httpStatus, errorCode: error.code, errorMessage: clip(error.message) } : failed
        } else if (error.kind === 'unknown') {
          data = { status: 'unknown' as const, httpStatus: error.httpStatus, errorCode: error.code, errorMessage: clip(error.message) }
        } else {
          if (error.kind === 'auth') this.gateway.invalidate()
          data = failed
        }
        this.logger.warn({ transactionId: row.id, requestId: row.requestId, code: error.code, kind: error.kind }, 'ABDM call did not go through')
      }
    }
    // A callback may already have answered it; only replace "sending".
    await this.prisma.abdmTransaction.updateMany({ where: { id, status: 'sending' }, data })
  }

  private async process(id: string) {
    const row = await this.prisma.abdmCallback.findUniqueOrThrow({
      where: { id },
      select: { id: true, orgId: true, branchId: true, facilityId: true, requestId: true, path: true, transactionId: true, body: true },
    })
    const handler = this.handlers.for(row.path)
    const now = new Date()
    if (!handler) {
      await this.prisma.abdmCallback.update({ where: { id }, data: { status: 'unhandled', processedAt: now } })
      return
    }
    try {
      const key = this.gateway.settings.key!
      await handler({ ...row, body: row.body ? openJson(key, row.body) : null })
      await this.prisma.abdmCallback.update({ where: { id }, data: { status: 'processed', processedAt: now, errorCode: null, errorMessage: null } })
    } catch (error) {
      this.logger.error({ err: error, callbackId: id, path: row.path }, 'ABDM callback handler failed')
      const code = error instanceof AbdmError ? error.code : 'HANDLER_FAILED'
      const message = error instanceof AbdmError ? error.message : 'Clinic OS could not act on this callback.'
      await this.prisma.abdmCallback.update({ where: { id }, data: { status: 'failed', processedAt: now, errorCode: code, errorMessage: clip(message) } })
    }
  }

  // Bodies can hold personal data and are kept only for troubleshooting: cleared once settled and older than the
  // retention period. The metadata stays as the history.
  async purge(now = new Date()) {
    const before = new Date(now.getTime() - this.gateway.settings.retentionDays * 24 * 60 * 60_000)
    await this.prisma.abdmTransaction.updateMany({
      where: { payload: { not: null }, status: { in: ['completed', 'failed', 'unknown', 'timed_out'] }, updatedAt: { lt: before } },
      data: { payload: null },
    })
    await this.prisma.abdmCallback.updateMany({
      where: { body: { not: null }, status: { in: ['processed', 'unhandled', 'failed'] }, receivedAt: { lt: before } },
      data: { body: null },
    })
  }
}
