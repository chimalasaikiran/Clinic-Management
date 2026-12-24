import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'
import { PrismaService } from '../../database/prisma.service'
import { callbackError, clip } from './abdm.logic'
import { AbdmCallbackHandlers, ReceivedCallback } from './callback-handlers'
import { AbdmCareContextsService, CareContext } from './care-contexts.service'
import { AbdmGateway } from './gateway.client'
import { abdmGender, abhaNumberValue, LINK_TOKEN_MARGIN_MS, linkTokenExpiry, patientGroups, readTokenAnswer } from './linking.logic'
import { openJson, sealJson } from './sealed'
import { AbdmTransactionsService } from './transactions.service'

export const TOKEN_PATH = '/api/v3/hip/token/on-generate-token'
export const ON_CARECONTEXT_PATH = '/api/v3/link/on_carecontext'
export const CONTEXT_ON_NOTIFY_PATH = '/api/v3/links/context/on-notify'
export const SMS_ON_NOTIFY_PATH = '/api/v3/patients/sms/on-notify'

const SWEEP_MS = 30_000
const BATCH = 200
// Linked care contexts are compared with their records again after this long, for the types added since.
const RECHECK_MS = 15 * 60_000
// Only visits signed this recently are compared: records are rarely added to an older visit.
const RECHECK_WINDOW_MS = 90 * 24 * 60 * 60_000
// The SMS for a patient without an ABHA goes out for a visit signed this recently, so turning sharing on for a branch
// does not text every past patient.
const SMS_WINDOW_MS = 24 * 60 * 60_000
// Our calls that ended without an answer. A call in "unknown" (no reply in time) is left alone: ABDM may have it, and
// the exchange log offers the retry. An answer that arrives after "timed_out" is still applied (see onToken, onLinked).
const SETTLED_UNANSWERED = ['failed', 'timed_out'] as const
// ABDM remembers a refused token request and answers the same request again with ABDM-1092 for at least 69 seconds
// (observed; the window is not published). A person's retry waits longer than that.
const RETRY_WAIT_MS = 5 * 60_000
// ABDM-1026: the link token is invalid; a fresh one is needed.
const INVALID_TOKEN = 'ABDM-1026'

export interface SweepResult {
  tokensRequested: number
  linkCalls: number
  notices: number
  smsNotices: number
}

interface Candidate {
  org_id: string
  branch_id: string
  facility_id: string
  patient_id: string
  abha_address: string
  encounter_id: string
}

// HIP-initiated linking (M2, HIP_INTI_LINK_504/505 and HIP_INIT_NOTIFY_HIECM). Nobody presses a button: once a visit
// is signed at a branch that shares records, a sweep links it to the patient's verified ABHA address, asking ABDM for
// a link token first when none is held. Records added to a linked visit later are announced with a change notice.
// For a patient with no ABHA on record, ABDM is asked to text them a link to find the clinic from a PHR app.
@Injectable()
export class AbdmHipLinkingService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('AbdmHipLinking')
  private timer: NodeJS.Timeout | null = null
  private running = false

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
    private readonly transactions: AbdmTransactionsService,
    private readonly careContexts: AbdmCareContextsService,
    private readonly handlers: AbdmCallbackHandlers,
  ) {}

  onModuleInit() {
    this.handlers.register(TOKEN_PATH, (callback) => this.onToken(callback))
    this.handlers.register(ON_CARECONTEXT_PATH, (callback) => this.onLinked(callback))
    this.handlers.register(CONTEXT_ON_NOTIFY_PATH, (callback) => this.onNotified(callback))
    // The transaction it answers is settled by the callbacks service; there is nothing more to record.
    this.handlers.register(SMS_ON_NOTIFY_PATH, async () => undefined)

    const { workerEnabled, configured, key } = this.gateway.settings
    if (!workerEnabled || !configured || !key) return
    this.timer = setInterval(() => void this.tick(), SWEEP_MS)
    this.timer.unref()
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer)
  }

  private async tick() {
    if (this.running) return
    this.running = true
    try {
      await this.sweep()
    } catch (error) {
      this.logger.error({ err: error }, 'ABDM linking sweep failed')
    } finally {
      this.running = false
    }
  }

  private get key() {
    return this.gateway.settings.key!
  }

  async sweep(now = new Date()): Promise<SweepResult> {
    await this.settleUnanswered(now)
    // Linking codes a patient never used are dropped once they expire (user-initiated linking).
    await this.prisma.abdmLinkRequest.updateMany({ where: { status: 'otp_sent', otpExpiresAt: { lt: now } }, data: { status: 'expired', otpHash: null, errorCode: 'OTP_EXPIRED' } })
    const { tokensRequested, linkCalls } = await this.linkNewVisits(now)
    const notices = await this.announceNewRecords(now)
    const smsNotices = await this.textPatientsWithoutAbha(now)
    return { tokensRequested, linkCalls, notices, smsNotices }
  }

  // A call ABDM refused outright, or never answered, leaves no callback behind: carry its outcome onto the token or
  // link that waited for it, so the sweep does not wait forever and the screens show why.
  private async settleUnanswered(now: Date) {
    const tokens = await this.prisma.abdmLinkToken.findMany({ where: { status: 'requested', transactionId: { not: null } }, select: { id: true, transactionId: true }, take: BATCH })
    const links = await this.prisma.abdmCareContextLink.findMany({ where: { status: 'pending', transactionId: { not: null } }, select: { transactionId: true }, distinct: ['transactionId'], take: BATCH })
    const ids = [...new Set([...tokens, ...links].map((row) => row.transactionId!))]
    if (!ids.length) return
    const ended = await this.prisma.abdmTransaction.findMany({
      where: { id: { in: ids }, status: { in: [...SETTLED_UNANSWERED] } },
      select: { id: true, errorCode: true, errorMessage: true },
    })
    for (const call of ended) {
      const error = { errorCode: call.errorCode ?? 'NO_ANSWER', errorMessage: call.errorMessage ?? 'ABDM did not answer this call.' }
      await this.prisma.abdmLinkToken.updateMany({ where: { transactionId: call.id, status: 'requested' }, data: { status: 'refused', ...error } })
      await this.prisma.abdmCareContextLink.updateMany({ where: { transactionId: call.id, status: 'pending' }, data: { status: 'failed', ...error, checkedAt: now } })
    }
  }

  // ─── Linking signed visits ───────────────────────────────────────────────────

  private async linkNewVisits(now: Date) {
    // Signed visits at a HIP branch, for patients with a verified ABHA address, not yet linked to that address.
    const rows = await this.prisma.$queryRaw<Candidate[]>`
      select e.org_id, e.branch_id, f.facility_id, e.patient_id, l.abha_address, e.id as encounter_id
      from encounters e
      join abdm_facilities f on f.branch_id = e.branch_id and f.hip_enabled
      join patient_abha_links l on l.patient_id = e.patient_id and l.org_id = e.org_id and l.unlinked_at is null and l.abha_address is not null
      where e.status = 'signed'
        and not exists (select 1 from abdm_care_context_links c where c.encounter_id = e.id and c.abha_address = l.abha_address)
      order by e.signed_at
      limit ${BATCH}`
    const groups = new Map<string, { first: Candidate; encounterIds: string[] }>()
    for (const row of rows) {
      const key = `${row.facility_id}|${row.patient_id}|${row.abha_address}`
      const group = groups.get(key) ?? { first: row, encounterIds: [] }
      group.encounterIds.push(row.encounter_id)
      groups.set(key, group)
    }

    let tokensRequested = 0
    let linkCalls = 0
    for (const { first, encounterIds } of groups.values()) {
      try {
        const token = await this.prisma.abdmLinkToken.findUnique({
          where: { facilityId_patientId_abhaAddress: { facilityId: first.facility_id, patientId: first.patient_id, abhaAddress: first.abha_address } },
          select: { id: true, status: true, token: true, expiresAt: true },
        })
        // Waiting for ABDM, or refused and waiting for a person: nothing to do yet.
        if (token?.status === 'requested' || token?.status === 'refused') continue
        if (!token || !token.token || !token.expiresAt || token.expiresAt.getTime() - LINK_TOKEN_MARGIN_MS < now.getTime()) {
          if (await this.requestToken(first, token?.id ?? null)) tokensRequested++
          continue
        }
        if (await this.link(first, encounterIds, openJson<string>(this.key, token.token))) linkCalls++
      } catch (error) {
        this.logger.error({ err: error, patientId: first.patient_id, facilityId: first.facility_id }, 'Could not link visits to ABHA')
      }
    }
    return { tokensRequested, linkCalls }
  }

  // Asks ABDM for a link token with the details the verified ABHA holds: the patient record's name, gender and year of
  // birth, which registration takes from the verified ABHA and keeps read-only.
  private async requestToken(group: Candidate, existingId: string | null): Promise<boolean> {
    const [patient, abha] = await Promise.all([
      this.prisma.patient.findUniqueOrThrow({ where: { id: group.patient_id }, select: { fullName: true, gender: true, dateOfBirth: true } }),
      this.prisma.patientAbhaLink.findFirst({ where: { patientId: group.patient_id, unlinkedAt: null }, select: { abhaNumber: true } }),
    ])
    const abhaNumber = abhaNumberValue(abha?.abhaNumber ?? null)
    await this.prisma.transaction(async (tx) => {
      const call = await this.transactions.enqueue({
        orgId: group.org_id, branchId: group.branch_id, facilityId: group.facility_id,
        operation: 'hip.link.generate-token', method: 'POST', path: '/api/hiecm/v3/token/generate-token',
        headers: { 'X-HIP-ID': group.facility_id },
        body: { ...(abhaNumber ? { abhaNumber } : {}), abhaAddress: group.abha_address, name: patient.fullName, gender: abdmGender(patient.gender), yearOfBirth: patient.dateOfBirth.getUTCFullYear() },
      }, tx)
      const data = { status: 'requested' as const, token: null, expiresAt: null, issuedAt: null, transactionId: call.id, errorCode: null, errorMessage: null, requestedAt: new Date() }
      if (existingId) await tx.abdmLinkToken.update({ where: { id: existingId }, data })
      else await tx.abdmLinkToken.create({ data: { ...data, orgId: group.org_id, branchId: group.branch_id, facilityId: group.facility_id, patientId: group.patient_id, abhaAddress: group.abha_address } })
    })
    return true
  }

  private async link(group: Candidate, encounterIds: string[], token: string): Promise<boolean> {
    const contexts = (await this.careContexts.forEncounters(group.org_id, encounterIds)).filter((context) => context.facilityId === group.facility_id)
    if (!contexts.length) return false
    const [patient, abha] = await Promise.all([
      this.prisma.patient.findUniqueOrThrow({ where: { id: group.patient_id }, select: { mrn: true, fullName: true } }),
      this.prisma.patientAbhaLink.findFirst({ where: { patientId: group.patient_id, unlinkedAt: null }, select: { abhaNumber: true } }),
    ])
    const abhaNumber = abhaNumberValue(abha?.abhaNumber ?? null)
    await this.prisma.transaction(async (tx) => {
      const call = await this.transactions.enqueue({
        orgId: group.org_id, branchId: group.branch_id, facilityId: group.facility_id,
        operation: 'hip.link.carecontext', method: 'POST', path: '/api/hiecm/hip/v3/link/carecontext',
        headers: { 'X-HIP-ID': group.facility_id, 'X-LINK-TOKEN': token },
        body: { ...(abhaNumber ? { abhaNumber } : {}), abhaAddress: group.abha_address, patient: patientGroups({ reference: patient.mrn, display: patient.fullName }, contexts) },
      }, tx)
      await tx.abdmCareContextLink.createMany({
        data: contexts.map((context) => this.linkRow(group, context, { source: 'hip_initiated', status: 'pending', transactionId: call.id })),
        skipDuplicates: true,
      })
    })
    return true
  }

  private linkRow(group: Candidate, context: CareContext, extra: { source: string; status: 'pending' | 'linked'; transactionId: string | null }) {
    return {
      orgId: group.org_id, branchId: context.branchId, facilityId: context.facilityId, patientId: group.patient_id, encounterId: context.encounterId,
      abhaAddress: group.abha_address, hiTypes: [...context.hiTypes], ...extra,
    }
  }

  // ─── Records added to a linked visit ────────────────────────────────────────

  private async announceNewRecords(now: Date) {
    const links = await this.prisma.abdmCareContextLink.findMany({
      where: {
        status: 'linked',
        notifyHiTypes: { isEmpty: true },
        OR: [{ checkedAt: null }, { checkedAt: { lt: new Date(now.getTime() - RECHECK_MS) } }],
        encounter: { signedAt: { gt: new Date(now.getTime() - RECHECK_WINDOW_MS) } },
      },
      orderBy: { checkedAt: { sort: 'asc', nulls: 'first' } },
      take: BATCH,
      select: { id: true, orgId: true, branchId: true, facilityId: true, encounterId: true, abhaAddress: true, hiTypes: true, patient: { select: { mrn: true } } },
    })
    let notices = 0
    const byOrg = new Map<string, typeof links>()
    for (const link of links) byOrg.set(link.orgId, [...(byOrg.get(link.orgId) ?? []), link])
    for (const [orgId, rows] of byOrg) {
      const current = new Map((await this.careContexts.forEncounters(orgId, rows.map((row) => row.encounterId))).map((context) => [context.encounterId, context]))
      for (const link of rows) {
        const context = current.get(link.encounterId)
        const added = context?.hiTypes.filter((type) => !link.hiTypes.includes(type)) ?? []
        if (!context || !added.length) {
          await this.prisma.abdmCareContextLink.update({ where: { id: link.id }, data: { checkedAt: now } })
          continue
        }
        await this.prisma.transaction(async (tx) => {
          const call = await this.transactions.enqueue({
            orgId, branchId: link.branchId, facilityId: link.facilityId,
            operation: 'hip.link.context-notify', method: 'POST', path: '/api/hiecm/hip/v3/link/context/notify',
            headers: { 'X-HIP-ID': link.facilityId },
            body: {
              notification: {
                patient: { id: link.abhaAddress },
                careContext: { patientReference: link.patient.mrn, careContextReference: context.reference },
                hiTypes: added,
                date: now.toISOString(),
                hip: { id: link.facilityId },
              },
            },
          }, tx)
          await tx.abdmCareContextLink.update({ where: { id: link.id }, data: { notifyHiTypes: added, notifyTransactionId: call.id, checkedAt: now } })
        })
        notices++
      }
    }
    return notices
  }

  // ─── Patients without an ABHA ───────────────────────────────────────────────

  private async textPatientsWithoutAbha(now: Date) {
    const rows = await this.prisma.$queryRaw<Array<{ org_id: string; branch_id: string; facility_id: string; facility_name: string; patient_id: string; mobile: string; encounter_id: string }>>`
      select e.org_id, e.branch_id, f.facility_id, coalesce(f.abdm_name, b.name) as facility_name, p.id as patient_id, p.mobile, e.id as encounter_id
      from encounters e
      join abdm_facilities f on f.branch_id = e.branch_id and f.hip_enabled
      join branches b on b.id = e.branch_id
      join patients p on p.id = e.patient_id
      where e.status = 'signed' and e.signed_at > ${new Date(now.getTime() - SMS_WINDOW_MS)}
        and p.notify_sms
        and not exists (select 1 from patient_abha_links l where l.patient_id = p.id and l.unlinked_at is null)
        and not exists (select 1 from abdm_sms_notices n where n.encounter_id = e.id)
      order by e.signed_at
      limit ${BATCH}`
    for (const row of rows) {
      await this.prisma.transaction(async (tx) => {
        // No X-HIP-ID on this call: ABDM's collection sends none, and the facility is named in the body.
        const call = await this.transactions.enqueue({
          orgId: row.org_id, branchId: row.branch_id, facilityId: row.facility_id,
          operation: 'hip.link.sms-notify', method: 'POST', path: '/api/hiecm/hip/v3/link/patient/links/sms/notify2',
          body: { notification: { phoneNo: row.mobile, hip: { id: row.facility_id, name: clip(row.facility_name, 100) } } },
        }, tx)
        await tx.abdmSmsNotice.create({ data: { orgId: row.org_id, facilityId: row.facility_id, patientId: row.patient_id, encounterId: row.encounter_id, transactionId: call.id } })
      })
    }
    return rows.length
  }

  // ─── For people ─────────────────────────────────────────────────────────────

  // Where linking stands for one patient: the link token for each facility and address, and each visit's link. The
  // token itself is never returned.
  async patientStatus(orgId: string, patientId: string) {
    const patient = await this.prisma.patient.findFirst({ where: { id: patientId, orgId }, select: { id: true } })
    if (!patient) return null
    const [tokens, links] = await Promise.all([
      this.prisma.abdmLinkToken.findMany({
        where: { orgId, patientId },
        orderBy: { requestedAt: 'desc' },
        select: { id: true, facilityId: true, abhaAddress: true, status: true, expiresAt: true, errorCode: true, errorMessage: true, requestedAt: true, issuedAt: true },
      }),
      this.prisma.abdmCareContextLink.findMany({
        where: { orgId, patientId },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true, facilityId: true, abhaAddress: true, source: true, status: true, hiTypes: true, notifyHiTypes: true, linkedAt: true, errorCode: true, errorMessage: true, createdAt: true,
          encounter: { select: { id: true, reference: true, type: true, signedAt: true } },
        },
      }),
    ])
    return { tokens, links }
  }

  // Lets the sweep try again after ABDM refused: the refused token is asked for afresh and failed links are sent again.
  // ABDM answers a repeat inside its duplicate window with ABDM-1092, so a refusal younger than that is not retried.
  async retry(orgId: string, patientId: string, now = new Date()) {
    const recent = await this.prisma.abdmLinkToken.count({ where: { orgId, patientId, status: 'refused', updatedAt: { gt: new Date(now.getTime() - RETRY_WAIT_MS) } } })
    if (recent) return { retried: false as const, waitSeconds: RETRY_WAIT_MS / 1000 }
    await this.prisma.transaction(async (tx) => {
      await tx.abdmLinkToken.deleteMany({ where: { orgId, patientId, status: 'refused' } })
      await tx.abdmCareContextLink.deleteMany({ where: { orgId, patientId, status: 'failed' } })
    })
    return { retried: true as const, waitSeconds: 0 }
  }

  // ─── ABDM's answers ─────────────────────────────────────────────────────────

  async onToken(callback: ReceivedCallback) {
    if (!callback.transactionId) return
    const row = await this.prisma.abdmLinkToken.findFirst({ where: { transactionId: callback.transactionId, orgId: callback.orgId }, select: { id: true, abhaAddress: true } })
    if (!row) return
    const error = callbackError(callback.body)
    const answer = readTokenAnswer(callback.body)
    // The answer is to this exact request, so a late one is applied even after the wait ran out and it was marked refused.
    const open = { id: row.id, status: { in: ['requested' as const, 'refused' as const] } }
    const refuse = (errorCode: string, errorMessage: string) =>
      this.prisma.abdmLinkToken.updateMany({ where: open, data: { status: 'refused', errorCode, errorMessage: clip(errorMessage, 500) } })
    if (error) return void (await refuse(error.code ?? 'ABDM_ERROR', error.message ?? 'ABDM refused the link token request.'))
    if (!answer.linkToken) return void (await refuse('NO_LINK_TOKEN', 'ABDM answered without a link token.'))
    // ABDM-1038 is a token for another address; refusing one that names another address keeps it from being used.
    if (answer.abhaAddress && answer.abhaAddress.toLowerCase() !== row.abhaAddress.toLowerCase()) return void (await refuse('ADDRESS_MISMATCH', 'ABDM issued the token for a different ABHA address.'))
    const issuedAt = new Date()
    await this.prisma.abdmLinkToken.updateMany({
      where: open,
      data: { status: 'issued', token: sealJson(this.key, answer.linkToken), issuedAt, expiresAt: linkTokenExpiry(answer.linkToken, issuedAt), errorCode: null, errorMessage: null },
    })
  }

  async onLinked(callback: ReceivedCallback) {
    if (!callback.transactionId) return
    const where = { transactionId: callback.transactionId, orgId: callback.orgId, status: { in: ['pending' as const, 'failed' as const] } }
    const error = callbackError(callback.body)
    const now = new Date()
    if (!error) {
      await this.prisma.abdmCareContextLink.updateMany({ where, data: { status: 'linked', linkedAt: now, checkedAt: now, errorCode: null, errorMessage: null } })
      return
    }
    if (error.code === INVALID_TOKEN) {
      // The token is no good: forget the attempt and let the next sweep fetch a fresh token and link again.
      const links = await this.prisma.abdmCareContextLink.findMany({ where, select: { facilityId: true, patientId: true, abhaAddress: true } })
      await this.prisma.transaction(async (tx) => {
        await tx.abdmCareContextLink.deleteMany({ where })
        for (const link of links) {
          await tx.abdmLinkToken.updateMany({ where: { facilityId: link.facilityId, patientId: link.patientId, abhaAddress: link.abhaAddress, status: 'issued' }, data: { expiresAt: now } })
        }
      })
      return
    }
    await this.prisma.abdmCareContextLink.updateMany({ where, data: { status: 'failed', errorCode: error.code ?? 'ABDM_ERROR', errorMessage: clip(error.message ?? 'ABDM refused the link.', 500), checkedAt: now } })
  }

  async onNotified(callback: ReceivedCallback) {
    if (!callback.transactionId) return
    const link = await this.prisma.abdmCareContextLink.findFirst({ where: { notifyTransactionId: callback.transactionId, orgId: callback.orgId }, select: { id: true, hiTypes: true, notifyHiTypes: true } })
    if (!link) return
    const error = callbackError(callback.body)
    if (error) {
      // Kept as sent, so the next sweep does not send the same notice again; the exchange log offers the retry.
      await this.prisma.abdmCareContextLink.update({ where: { id: link.id }, data: { errorCode: error.code ?? 'ABDM_ERROR', errorMessage: clip(error.message ?? 'ABDM refused the change notice.', 500) } })
      return
    }
    await this.prisma.abdmCareContextLink.update({
      where: { id: link.id },
      data: { hiTypes: [...new Set([...link.hiTypes, ...link.notifyHiTypes])], notifyHiTypes: [], errorCode: null, errorMessage: null },
    })
  }
}
