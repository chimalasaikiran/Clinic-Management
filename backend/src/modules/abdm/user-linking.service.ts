import { randomUUID } from 'node:crypto'
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { PrismaService } from '../../database/prisma.service'
import { ChannelsService } from '../messaging/channels.service'
import { MESSAGING_TRANSPORT, ProviderError, Transport } from '../messaging/providers'
import { AbdmError, clip } from './abdm.logic'
import { AbdmCallbackHandlers, ReceivedCallback } from './callback-handlers'
import { AbdmCareContextsService } from './care-contexts.service'
import { AbdmGateway } from './gateway.client'
import { matchDiscovery, newOtp, OTP_MAX_ATTEMPTS, OTP_MAX_SENDS, OTP_MINUTES, otpHash, otpMatches, patientGroups, readConfirm, readDiscover, readInit } from './linking.logic'
import { AbdmTransactionsService } from './transactions.service'

export const DISCOVER_PATH = '/api/v3/hip/patient/care-context/discover'
export const INIT_PATH = '/api/v3/hip/link/care-context/init'
export const CONFIRM_PATH = '/api/v3/hip/link/care-context/confirm'

// The answer to a discovery that found nothing. NHA's reference integration (ABDM-wrapper) sends this code; the
// specification names none. The same answer is given when a patient matched but has nothing left to link, so a
// discovery never reveals whether someone is a patient here.
const NOT_FOUND = { code: 'ABDM-1010', message: 'Patient not found' }

interface Refusal {
  code: string
  message: string
}

// User-initiated linking (M2, USER_INIT_LINK_603 to 607). A patient searches for the clinic in a PHR app; ABDM sends
// their verified details here; the clinic offers the visits that match; the patient picks some; the clinic texts a
// code to the mobile on the record, through the clinic's own MSG91 channel and DLT template; the patient types it in
// the PHR app; the clinic checks it and links the visits.
//
// The code goes straight to MSG91 and nowhere else: not to the inbox, the outbox, a log or the database. Only an HMAC
// of it, keyed with ABDM_SECRET_KEY and bound to the link reference, is kept until it is used or expires.
@Injectable()
export class AbdmUserLinkingService implements OnModuleInit {
  private readonly logger = new Logger('AbdmUserLinking')

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
    private readonly transactions: AbdmTransactionsService,
    private readonly careContexts: AbdmCareContextsService,
    private readonly handlers: AbdmCallbackHandlers,
    private readonly channels: ChannelsService,
    @Inject(MESSAGING_TRANSPORT) private readonly transport: Transport,
  ) {}

  onModuleInit() {
    this.handlers.register(DISCOVER_PATH, (callback) => this.discover(callback))
    this.handlers.register(INIT_PATH, (callback) => this.init(callback))
    this.handlers.register(CONFIRM_PATH, (callback) => this.confirm(callback))
  }

  private get key() {
    return this.gateway.settings.key!
  }

  private answer(callback: ReceivedCallback, operation: string, path: string, body: Record<string, unknown>, headers?: Record<string, string>) {
    return this.transactions.enqueue({
      orgId: callback.orgId, branchId: callback.branchId, facilityId: callback.facilityId,
      operation, method: 'POST', path, headers, expectsCallback: false,
      body: { ...body, response: { requestId: callback.requestId } },
    })
  }

  // ─── Discovery ──────────────────────────────────────────────────────────────

  async discover(callback: ReceivedCallback) {
    const request = readDiscover(callback.body)
    if (!request.transactionId || !request.abhaAddress) throw new AbdmError('rejected', 'DISCOVER_MALFORMED', 'The discovery had no transaction id or ABHA address, so it cannot be answered.')
    // A redelivery under a new REQUEST-ID: the first one was answered.
    const seen = await this.prisma.abdmLinkRequest.findUnique({ where: { facilityId_abdmTransactionId: { facilityId: callback.facilityId, abdmTransactionId: request.transactionId } }, select: { id: true } })
    if (seen) return

    const or = [
      ...(request.mobile ? [{ mobile: request.mobile }, { altMobile: request.mobile }] : []),
      ...(request.mrn ? [{ mrn: { equals: request.mrn, mode: 'insensitive' as const } }] : []),
    ]
    const candidates = or.length
      ? await this.prisma.patient.findMany({ where: { orgId: callback.orgId, status: 'active', OR: or }, take: 50, select: { id: true, mrn: true, fullName: true, gender: true, dateOfBirth: true, mobile: true, altMobile: true } })
      : []
    const match = matchDiscovery(request, candidates)
    const contexts = match ? await this.unlinked(callback.orgId, match.patient.id, callback.branchId) : []
    // On-discover is sent with X-HIU-ID naming this facility, as ABDM's collection and NHA's guide both show it.
    const headers = { 'X-HIU-ID': callback.facilityId }
    const path = '/api/hiecm/user-initiated-linking/v3/patient/care-context/on-discover'

    await this.prisma.transaction(async (tx) => {
      const base = { orgId: callback.orgId, branchId: callback.branchId, facilityId: callback.facilityId, abdmTransactionId: request.transactionId!, abhaAddress: request.abhaAddress! }
      if (!match || !contexts.length) {
        await tx.abdmLinkRequest.create({ data: { ...base, status: 'failed', errorCode: NOT_FOUND.code, errorMessage: match ? 'Matched a patient with nothing left to link.' : 'No single patient matched.' } })
        await this.transactions.enqueue({
          orgId: callback.orgId, branchId: callback.branchId, facilityId: callback.facilityId, operation: 'hip.discover.on-discover', method: 'POST', path, headers, expectsCallback: false,
          body: { transactionId: request.transactionId, error: NOT_FOUND, response: { requestId: callback.requestId } },
        }, tx)
        return
      }
      await tx.abdmLinkRequest.create({ data: { ...base, patientId: match.patient.id, matchedBy: match.matchedBy, offered: contexts.map((c) => c.encounterId), status: 'discovered' } })
      await this.transactions.enqueue({
        orgId: callback.orgId, branchId: callback.branchId, facilityId: callback.facilityId, operation: 'hip.discover.on-discover', method: 'POST', path, headers, expectsCallback: false,
        body: {
          transactionId: request.transactionId,
          patient: patientGroups({ reference: match.patient.mrn, display: match.patient.fullName }, contexts),
          matchedBy: match.matchedBy,
          response: { requestId: callback.requestId },
        },
      }, tx)
    })
  }

  // The patient's visits at this branch not linked to any ABHA address yet (ABDM-1056 otherwise).
  private async unlinked(orgId: string, patientId: string, branchId: string) {
    const [contexts, linked] = await Promise.all([
      this.careContexts.forPatient(orgId, patientId, branchId),
      this.prisma.abdmCareContextLink.findMany({ where: { orgId, patientId, status: { in: ['pending', 'linked'] } }, select: { encounterId: true } }),
    ])
    const taken = new Set(linked.map((row) => row.encounterId))
    return contexts.filter((context) => !taken.has(context.encounterId))
  }

  // ─── The patient's choice, and the code ─────────────────────────────────────

  async init(callback: ReceivedCallback) {
    const input = readInit(callback.body)
    const path = '/api/hiecm/user-initiated-linking/v3/link/care-context/on-init'
    const refuse = async (refusal: Refusal, requestId?: string) => {
      if (requestId) await this.prisma.abdmLinkRequest.updateMany({ where: { id: requestId, status: { in: ['discovered', 'otp_sent'] } }, data: { status: 'failed', otpHash: null, errorCode: refusal.code, errorMessage: refusal.message } })
      await this.answer(callback, 'hip.link.on-init', path, { transactionId: input.transactionId, error: refusal })
    }
    if (!input.transactionId) throw new AbdmError('rejected', 'INIT_MALFORMED', 'The link request had no transaction id, so it cannot be answered.')

    const request = await this.prisma.abdmLinkRequest.findUnique({
      where: { facilityId_abdmTransactionId: { facilityId: callback.facilityId, abdmTransactionId: input.transactionId } },
      select: { id: true, orgId: true, patientId: true, abhaAddress: true, offered: true, status: true, otpSends: true },
    })
    if (!request || request.orgId !== callback.orgId || !request.patientId || !['discovered', 'otp_sent'].includes(request.status)) {
      return refuse({ code: 'LINK_REQUEST_UNKNOWN', message: 'No records were offered for this request. Search for the facility again.' })
    }
    if (input.abhaAddress && input.abhaAddress.toLowerCase() !== request.abhaAddress.toLowerCase()) {
      return refuse({ code: 'ABHA_ADDRESS_MISMATCH', message: 'This request is for a different ABHA address.' }, request.id)
    }

    const chosen = input.references.length
      ? await this.prisma.encounter.findMany({ where: { orgId: callback.orgId, reference: { in: input.references }, id: { in: request.offered } }, select: { id: true } })
      : []
    if (!chosen.length || chosen.length !== input.references.length) {
      return refuse({ code: 'CARE_CONTEXT_UNKNOWN', message: 'Choose from the records this facility offered.' }, request.id)
    }
    const selected = chosen.map((row) => row.id)
    if (await this.prisma.abdmCareContextLink.count({ where: { encounterId: { in: selected }, status: { in: ['pending', 'linked'] } } })) {
      return refuse({ code: 'ABDM-1056', message: 'This care context has already been linked.' }, request.id)
    }
    if (request.otpSends >= OTP_MAX_SENDS) {
      return refuse({ code: 'OTP_LIMIT', message: 'Too many codes were sent for this request. Search for the facility again later.' }, request.id)
    }

    const [facility, sms, patient] = await Promise.all([
      this.prisma.abdmFacility.findUnique({ where: { facilityId: callback.facilityId }, select: { linkOtpTemplateRef: true, abdmName: true, branch: { select: { name: true } } } }),
      this.channels.credentials(callback.orgId, 'sms'),
      this.prisma.patient.findUniqueOrThrow({ where: { id: request.patientId }, select: { mobile: true } }),
    ])
    if (!facility?.linkOtpTemplateRef || !sms) {
      this.logger.warn({ facilityId: callback.facilityId, template: Boolean(facility?.linkOtpTemplateRef), sms: Boolean(sms) }, 'Patient-started linking refused: no SMS channel or linking template')
      return refuse({ code: 'HIP_OTP_UNAVAILABLE', message: 'This facility cannot send a verification code right now. Please ask at the facility.' }, request.id)
    }

    const linkReference = randomUUID()
    const code = newOtp()
    const expiresAt = new Date(Date.now() + OTP_MINUTES * 60_000)
    try {
      await this.transport.sms.send(sms.config, sms.secrets, {
        to: `91${patient.mobile}`,
        body: '',
        subject: null,
        template: { ref: facility.linkOtpTemplateRef, locale: 'en', parameters: [code, clip(facility.abdmName ?? facility.branch.name, 60)] },
      })
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      if (error.kind === 'auth') await this.channels.markFailed(sms.id, error.message)
      // Only the provider's code is logged: the message carried the code.
      this.logger.warn({ facilityId: callback.facilityId, code: error.code, kind: error.kind }, 'Linking code SMS was not sent')
      return refuse({ code: 'OTP_NOT_SENT', message: 'The verification code could not be sent. Please try again.' }, request.id)
    }

    await this.prisma.transaction(async (tx) => {
      await tx.abdmLinkRequest.update({
        where: { id: request.id },
        data: { status: 'otp_sent', selected, linkReference, otpHash: otpHash(this.key, linkReference, code), otpExpiresAt: expiresAt, otpSends: { increment: 1 }, attempts: 0, errorCode: null, errorMessage: null },
      })
      await this.transactions.enqueue({
        orgId: callback.orgId, branchId: callback.branchId, facilityId: callback.facilityId, operation: 'hip.link.on-init', method: 'POST', path, expectsCallback: false,
        body: {
          transactionId: input.transactionId,
          link: { referenceNumber: linkReference, authenticationType: 'DIRECT', meta: { communicationMedium: 'MOBILE', communicationHint: 'OTP', communicationExpiry: expiresAt.toISOString() } },
          response: { requestId: callback.requestId },
        },
      }, tx)
    })
  }

  // ─── The code comes back ────────────────────────────────────────────────────

  async confirm(callback: ReceivedCallback) {
    const { linkReference, token } = readConfirm(callback.body)
    const path = '/api/hiecm/user-initiated-linking/v3/link/care-context/on-confirm'
    const refuse = async (refusal: Refusal) => {
      await this.answer(callback, 'hip.link.on-confirm', path, { error: refusal })
    }
    const request = linkReference && /^[0-9a-f-]{36}$/i.test(linkReference)
      ? await this.prisma.abdmLinkRequest.findUnique({
          where: { linkReference },
          select: { id: true, orgId: true, facilityId: true, patientId: true, abhaAddress: true, selected: true, status: true, otpHash: true, otpExpiresAt: true, attempts: true },
        })
      : null
    if (!request || request.orgId !== callback.orgId || request.facilityId !== callback.facilityId || !request.patientId) {
      return refuse({ code: 'LINK_REFERENCE_UNKNOWN', message: 'This link request is not known here. Search for the facility again.' })
    }
    if (request.status !== 'otp_sent' || !request.otpHash || !request.otpExpiresAt) {
      return refuse({ code: 'LINK_REQUEST_CLOSED', message: 'This link request has ended. Search for the facility again.' })
    }
    if (request.otpExpiresAt.getTime() < Date.now()) {
      await this.prisma.abdmLinkRequest.updateMany({ where: { id: request.id, status: 'otp_sent' }, data: { status: 'expired', otpHash: null, errorCode: 'OTP_EXPIRED' } })
      return refuse({ code: 'OTP_EXPIRED', message: 'The verification code has expired. Search for the facility again to get a new one.' })
    }

    if (!token || !otpMatches(this.key, linkReference!, token, request.otpHash)) {
      const attempts = request.attempts + 1
      const last = attempts >= OTP_MAX_ATTEMPTS
      // Conditional on the attempt count read, so two wrong answers at once cannot both count as the first.
      await this.prisma.abdmLinkRequest.updateMany({
        where: { id: request.id, status: 'otp_sent', attempts: request.attempts },
        data: last ? { attempts, status: 'failed', otpHash: null, errorCode: 'OTP_INVALID', errorMessage: 'Wrong code entered too many times.' } : { attempts },
      })
      return refuse(last
        ? { code: 'OTP_INVALID', message: 'Wrong verification code entered too many times. Search for the facility again.' }
        : { code: 'OTP_INVALID', message: `Wrong verification code. ${OTP_MAX_ATTEMPTS - attempts} ${OTP_MAX_ATTEMPTS - attempts === 1 ? 'try' : 'tries'} left.` })
    }

    const contexts = await this.careContexts.forEncounters(callback.orgId, request.selected)
    const patient = await this.prisma.patient.findUniqueOrThrow({ where: { id: request.patientId }, select: { mrn: true, fullName: true } })
    const now = new Date()
    const linked = await this.prisma.transaction(async (tx) => {
      const { count } = await tx.abdmLinkRequest.updateMany({ where: { id: request.id, status: 'otp_sent', otpHash: request.otpHash }, data: { status: 'linked', otpHash: null, errorCode: null, errorMessage: null } })
      if (!count) return false
      await tx.abdmCareContextLink.createMany({
        data: contexts.map((context) => ({
          orgId: callback.orgId, branchId: context.branchId, facilityId: context.facilityId, patientId: request.patientId!, encounterId: context.encounterId,
          abhaAddress: request.abhaAddress, source: 'user_initiated', status: 'linked' as const, hiTypes: [...context.hiTypes], linkedAt: now, checkedAt: now,
        })),
        skipDuplicates: true,
      })
      await this.transactions.enqueue({
        orgId: callback.orgId, branchId: callback.branchId, facilityId: callback.facilityId, operation: 'hip.link.on-confirm', method: 'POST', path, expectsCallback: false,
        body: { patient: patientGroups({ reference: patient.mrn, display: patient.fullName }, contexts), response: { requestId: callback.requestId } },
      }, tx)
      return true
    })
    // The same code confirmed twice at once: the other delivery linked and answered.
    if (!linked) return refuse({ code: 'LINK_REQUEST_CLOSED', message: 'This link request has ended.' })
  }

}
