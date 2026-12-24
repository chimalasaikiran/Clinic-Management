import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, notFound, unprocessable } from '../../common/errors/app-error'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { ENV, Env } from '../../config/env'
import { CountersRepository, formatNumber } from '../../database/counters.repository'
import { isUniqueViolation } from '../../database/prisma-errors'
import { PrismaService, Tx } from '../../database/prisma.service'
import { AbdmCallbackHandlers, ReceivedCallback } from '../abdm/callback-handlers'
import { AbdmGateway } from '../abdm/gateway.client'
import { openJson, sealJson } from '../abdm/sealed'
import { AbdmTransactionsService } from '../abdm/transactions.service'
import { PatientsService } from '../patients/patients.service'
import type { CreatePatientInput } from '../patients/patients.schemas'
import { localDate } from '../scheduling/clinic-time'
import { AbhaLinksService, ALREADY_LINKED } from './abha-links.service'
import { AbhaProfile, isCounterId, matchShare, missingForRegistration, readShare, titleFor } from './abha.logic'

export const SHARE_PATH = '/api/v3/hip/patient/share'
// The test case expects the token to be valid for 60 minutes.
const TOKEN_MINUTES = 60
// on-share carries the expiry "as a number" with no unit named in the specification. Seconds is assumed here and must be
// confirmed at ABDM onboarding (docs/abdm-nhcx-spec-notes.md, Scan & Share).
const EXPIRY_VALUE = String(TOKEN_MINUTES * 60)

const shareSelect = {
  id: true, branchId: true, abhaNumber: true, abhaAddress: true, tokenNumber: true, outcome: true, status: true, heldReason: true, expiresAt: true, createdAt: true, closedAt: true,
  counter: { select: { id: true, counterId: true, name: true } },
  branch: { select: { id: true, name: true } },
  patient: { select: { id: true, mrn: true, fullName: true, gender: true, mobile: true } },
} as const

// Scan & Share at a registration counter (M1, SHARE_PATIENT_PROFILE_701 and 702). A patient scans the counter's QR code
// in their ABHA app and agrees to share; ABDM posts the profile to the bridge. Clinic OS registers or matches the
// patient without anyone typing, issues a counter token and answers on-share with it. The desk then books the visit.
@Injectable()
export class ScanShareService implements OnModuleInit {
  private readonly logger = new Logger('ScanShare')

  constructor(
    private readonly prisma: PrismaService,
    private readonly handlers: AbdmCallbackHandlers,
    private readonly gateway: AbdmGateway,
    private readonly transactions: AbdmTransactionsService,
    private readonly links: AbhaLinksService,
    private readonly patients: PatientsService,
    private readonly counters: CountersRepository,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  onModuleInit() {
    this.handlers.register(SHARE_PATH, (callback) => this.receive(callback))
  }

  // ─── Counters ──────────────────────────────────────────────────────────────

  async counterList(access: AccessContext) {
    const rows = await this.prisma.abdmCounter.findMany({
      where: { orgId: access.orgId },
      orderBy: [{ branch: { name: 'asc' } }, { counterId: 'asc' }],
      select: { id: true, counterId: true, name: true, active: true, createdAt: true, branch: { select: { id: true, name: true, abdmFacility: { select: { facilityId: true, hipEnabled: true } } } } },
    })
    const phr = this.gateway.settings.phrUrl
    return rows.map(({ branch, ...row }) => {
      const facility = branch.abdmFacility?.hipEnabled ? branch.abdmFacility.facilityId : null
      return {
        ...row,
        branch: { id: branch.id, name: branch.name },
        facilityId: facility,
        // The address the counter QR code holds (scan-and-register guidance). Null until the branch is a HIP facility and
        // the PHR host is known for this environment.
        qrUrl: facility && phr ? `${phr}/share-profile?hip-id=${encodeURIComponent(facility)}&counter-id=${encodeURIComponent(row.counterId)}` : null,
      }
    })
  }

  async createCounter(access: AccessContext, userId: string, input: { branchId: string; counterId: string; name: string }, client: ClientInfo) {
    if (!isCounterId(input.counterId)) throw unprocessable('COUNTER_ID_INVALID', 'A counter id is 1 to 20 letters and digits, for example OPD1.')
    const branch = await this.prisma.branch.findFirst({ where: { id: input.branchId, orgId: access.orgId }, select: { id: true, abdmFacility: { select: { hipEnabled: true } } } })
    if (!branch) throw notFound('Branch not found.')
    if (!branch.abdmFacility?.hipEnabled) throw unprocessable('BRANCH_NOT_HIP', 'Set this branch up as an ABDM facility that shares records (HIP) first.')
    try {
      const row = await this.prisma.abdmCounter.create({ data: { orgId: access.orgId, branchId: input.branchId, counterId: input.counterId, name: input.name, createdById: userId }, select: { id: true } })
      await this.audit.record({ action: 'abdm.counter.added', entityType: 'abdm_counter', entityId: row.id, orgId: access.orgId, actorUserId: userId, details: { branchId: input.branchId, counterId: input.counterId } }, client)
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict('COUNTER_EXISTS', 'This branch already has a counter with that id.')
      throw error
    }
    return this.counterList(access)
  }

  // The counter id never changes: a reprinted code with a new id starts a new queue. Name and availability can.
  async updateCounter(access: AccessContext, userId: string, id: string, input: { name: string; active: boolean }, client: ClientInfo) {
    const { count } = await this.prisma.abdmCounter.updateMany({ where: { id, orgId: access.orgId }, data: input })
    if (!count) throw notFound('Counter not found.')
    await this.audit.record({ action: 'abdm.counter.updated', entityType: 'abdm_counter', entityId: id, orgId: access.orgId, actorUserId: userId, details: input }, client)
    return this.counterList(access)
  }

  // ─── The share ─────────────────────────────────────────────────────────────

  async receive(callback: ReceivedCallback) {
    if (await this.prisma.abdmShare.findUnique({ where: { callbackId: callback.id }, select: { id: true } })) return
    const share = readShare(callback.body)
    const counter = share.context
      ? await this.prisma.abdmCounter.findFirst({ where: { orgId: callback.orgId, branchId: callback.branchId, counterId: share.context, active: true }, select: { id: true, counterId: true } })
      : null
    if (!counter || !share.profile.abhaAddress) {
      // UNVERIFIED: the failure form of on-share. Sent so the patient's app does not wait for a token that will not come.
      await this.transactions.enqueue({
        orgId: callback.orgId, branchId: callback.branchId, facilityId: callback.facilityId, operation: 'scan-share.on-share', method: 'POST', path: '/api/hiecm/patient-share/v3/on-share', expectsCallback: false,
        body: { acknowledgement: { status: 'FAILURE', abhaAddress: share.profile.abhaAddress }, error: { code: counter ? 'PROFILE_INCOMPLETE' : 'UNKNOWN_COUNTER', message: counter ? 'The shared profile has no ABHA address.' : 'This counter is not in use. Please ask at the desk.' }, response: { requestId: callback.requestId } },
      })
      this.logger.warn({ callbackId: callback.id, context: share.context }, 'Scan & Share for an unknown or inactive counter, or without an ABHA address')
      return
    }

    for (let attempt = 0; ; attempt++) {
      try {
        await this.prisma.transaction((tx) => this.registerShare(tx, callback, counter, share.profile))
        return
      } catch (error) {
        // Two scans by the same person raced for one open queue entry: the second run reuses the first one's.
        if (attempt === 0 && isUniqueViolation(error)) continue
        throw error
      }
    }
  }

  private async registerShare(tx: Tx, callback: ReceivedCallback, counter: { id: string; counterId: string }, profile: AbhaProfile) {
    const { orgId, branchId } = callback
    const now = new Date()
    let patientId: string | null = null
    let outcome: string
    let heldReason: string | null = null

    const candidates = await this.candidates(tx, orgId, profile)
    const match = matchShare(profile, candidates)
    if (match.kind === 'matched') {
      patientId = match.patientId
      const before = candidates.find((candidate) => candidate.id === patientId)!
      const link = before.linkedAbha ? await tx.patientAbhaLink.findFirst({ where: { orgId, patientId, unlinkedAt: null }, select: { abhaAddress: true, addresses: true } }) : null
      // The same person sharing another of their ABHA addresses updates the record, and creates no new one.
      outcome = link && profile.abhaAddress && !link.addresses.includes(profile.abhaAddress) ? 'address_added' : 'matched'
      if (profile.abhaNumber) await this.links.attach(tx, { orgId, patientId, profile, source: 'scan_share', flowId: null, userId: null })
    } else if (match.kind === 'uncertain') {
      outcome = 'held'
      heldReason = match.reason
    } else {
      const missing = missingForRegistration(profile)
      const title = profile.gender && profile.dateOfBirth ? titleFor(profile.gender, profile.dateOfBirth, localDate(now, this.env.CLINIC_TIMEZONE)) : null
      if (missing.length || !title) {
        outcome = 'held'
        heldReason = missing.length ? `The shared profile has no ${missing.join(', ')}, which a patient record needs.` : 'The record needs a title the desk chooses.'
      } else {
        patientId = await this.createPatient(tx, orgId, branchId, profile, title)
        outcome = 'registered'
      }
    }

    // One open queue entry per person per counter: a repeat scan keeps it and its token (702 step 3).
    const open = patientId ? await tx.abdmShare.findFirst({ where: { counterId: counter.id, patientId, status: { not: 'closed' } }, select: { id: true, tokenNumber: true, expiresAt: true } }) : null
    const tokenNumber = open?.tokenNumber ?? (await this.nextToken(tx, orgId, counter.id, now))
    const key = this.gateway.settings.key!
    const onShare = await this.transactions.enqueue(
      {
        orgId, branchId, facilityId: callback.facilityId, operation: 'scan-share.on-share', method: 'POST', path: '/api/hiecm/patient-share/v3/on-share', expectsCallback: false,
        body: { acknowledgement: { status: 'SUCCESS', abhaAddress: profile.abhaAddress, profile: { context: counter.counterId, tokenNumber, expiry: EXPIRY_VALUE } }, response: { requestId: callback.requestId } },
      },
      tx,
    )
    await tx.abdmShare.create({
      data: {
        orgId, branchId, counterId: counter.id, callbackId: callback.id, patientId: open ? null : patientId,
        abhaNumber: profile.abhaNumber, abhaAddress: profile.abhaAddress!, tokenNumber,
        outcome: open ? 'repeat' : outcome, status: open ? 'closed' : heldReason ? 'held' : 'waiting', heldReason: open ? null : heldReason,
        profile: open ? null : sealJson(key, profile), expiresAt: new Date(now.getTime() + TOKEN_MINUTES * 60_000),
        onShareTransactionId: onShare.id, closedAt: open ? now : null,
      },
    })
    await this.audit.record({ action: 'abdm.share.received', entityType: 'abdm_share', entityId: callback.id, orgId, details: { counter: counter.counterId, outcome: open ? 'repeat' : outcome, patientId, tokenNumber } }, null, tx)
  }

  private async candidates(tx: Tx, orgId: string, profile: AbhaProfile) {
    const linked = profile.abhaNumber ? await tx.patientAbhaLink.findMany({ where: { orgId, abhaNumber: profile.abhaNumber, unlinkedAt: null }, select: { patientId: true } }) : []
    const or = [
      ...(profile.mobile ? [{ mobile: profile.mobile }] : []),
      ...(profile.abhaNumber ? [{ abhaNumber: profile.abhaNumber }] : []),
      ...(linked.length ? [{ id: { in: linked.map((row) => row.patientId) } }] : []),
    ]
    if (!or.length) return []
    const rows = await tx.patient.findMany({
      where: { orgId, OR: or },
      take: 50,
      select: { id: true, fullName: true, mobile: true, gender: true, dateOfBirth: true, abhaNumber: true, abhaLinks: { where: { unlinkedAt: null }, select: { abhaNumber: true } } },
    })
    return rows.map(({ abhaLinks, dateOfBirth, ...row }) => ({ ...row, dateOfBirth: dateOfBirth.toISOString().slice(0, 10), linkedAbha: abhaLinks[0]?.abhaNumber ?? null }))
  }

  // A new record from the shared profile alone (701): nothing is typed and nothing missing is made up.
  private async createPatient(tx: Tx, orgId: string, branchId: string, profile: AbhaProfile, title: string) {
    const mrn = formatNumber('PT-', await this.counters.next(tx, orgId, 'patient_mrn'))
    const created = await tx.patient.create({
      data: {
        orgId, mrn, title, fullName: profile.name!, mobile: profile.mobile!, email: profile.email, pinCode: profile.pinCode!, gender: profile.gender!,
        dateOfBirth: new Date(`${profile.dateOfBirth}T00:00:00Z`), addressLine: profile.addressLine, city: profile.district, state: profile.state,
        homeBranchId: branchId, intakeUnit: 'ABDM Scan & Share',
      },
      select: { id: true },
    })
    await this.links.attach(tx, { orgId, patientId: created.id, profile, source: 'scan_share', flowId: null, userId: null })
    await this.audit.record({ action: 'patient.registered', entityType: 'patient', entityId: created.id, orgId, details: { mrn, source: 'abdm_scan_share' } }, null, tx)
    return created.id
  }

  private async nextToken(tx: Tx, orgId: string, counterId: string, now: Date) {
    const value = await this.counters.next(tx, orgId, `abdm-share:${counterId}:${localDate(now, this.env.CLINIC_TIMEZONE)}`)
    return `S-${String(value).padStart(2, '0')}`
  }

  // ─── The desk ──────────────────────────────────────────────────────────────

  async list(access: AccessContext, query: { branchId?: string; status?: 'waiting' | 'held' | 'closed'; page: number; pageSize: number }) {
    const scope = access.branchScope === 'all' ? {} : { branchId: { in: [...access.branchScope] } }
    if (query.branchId && access.branchScope !== 'all' && !access.branchScope.includes(query.branchId)) throw notFound('Branch not found.')
    const where = { orgId: access.orgId, ...scope, ...(query.branchId ? { branchId: query.branchId } : {}), ...(query.status ? { status: query.status } : { status: { not: 'closed' as const } }) }
    const [items, total] = await Promise.all([
      this.prisma.abdmShare.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize, select: shareSelect }),
      this.prisma.abdmShare.count({ where }),
    ])
    return { items, page: query.page, pageSize: query.pageSize, total }
  }

  // What was shared, for a held entry the desk is finishing.
  async detail(access: AccessContext, id: string) {
    const row = await this.scoped(access, id)
    const profile = row.profile ? openJson<AbhaProfile>(this.gateway.settings.key!, row.profile) : null
    return { ...row, profile: profile ? { ...profile, photo: null } : null, missing: profile ? missingForRegistration(profile) : [] }
  }

  // A held entry is matched to a record the desk chooses: one choice, no typing (702).
  async assign(access: AccessContext, userId: string, id: string, patientId: string, client: ClientInfo) {
    const row = await this.scoped(access, id)
    if (row.status !== 'held' || !row.profile) throw conflict('SHARE_NOT_HELD', 'Only an entry held for the desk can be matched.')
    await this.patients.get(access, patientId)
    const profile = openJson<AbhaProfile>(this.gateway.settings.key!, row.profile)
    await this.prisma.transaction(async (tx) => {
      if (profile.abhaNumber) await this.links.attach(tx, { orgId: access.orgId, patientId, profile, source: 'scan_share', flowId: null, userId })
      await this.settleHeld(tx, row.id, row.counter.id, patientId, 'matched')
      await this.audit.record({ action: 'abdm.share.matched', entityType: 'abdm_share', entityId: id, orgId: access.orgId, actorUserId: userId, details: { patientId } }, client, tx)
    })
    return this.detail(access, id)
  }

  // A held entry the desk registers, filling only what the shared profile lacked. What the profile carries stays.
  async register(access: AccessContext, userId: string, id: string, input: CreatePatientInput, client: ClientInfo) {
    const row = await this.scoped(access, id)
    if (row.status !== 'held' || !row.profile) throw conflict('SHARE_NOT_HELD', 'Only an entry held for the desk can be registered.')
    const profile = openJson<AbhaProfile>(this.gateway.settings.key!, row.profile)
    if (profile.abhaNumber && (await this.links.holder(this.prisma, access.orgId, profile.abhaNumber))) throw conflict('ABHA_ALREADY_LINKED', ALREADY_LINKED)
    const fields = {
      ...input,
      fullName: profile.name ?? input.fullName,
      gender: profile.gender ?? input.gender,
      dateOfBirth: profile.dateOfBirth ?? input.dateOfBirth,
      mobile: profile.mobile ?? input.mobile,
      pinCode: profile.pinCode ?? input.pinCode,
      abhaNumber: profile.abhaNumber,
      homeBranchId: row.branchId,
    }
    const patient = await this.patients.create(access, userId, fields, client, async (tx, created) => {
      if (profile.abhaNumber) await this.links.attach(tx, { orgId: access.orgId, patientId: created.id, profile, source: 'scan_share', flowId: null, userId })
      await this.settleHeld(tx, row.id, row.counter.id, created.id, 'registered')
    })
    return patient
  }

  async close(access: AccessContext, userId: string, id: string, client: ClientInfo) {
    const row = await this.scoped(access, id)
    if (row.status === 'closed') return this.detail(access, id)
    await this.prisma.abdmShare.update({ where: { id }, data: { status: 'closed', closedAt: new Date(), closedById: userId, profile: null } })
    await this.audit.record({ action: 'abdm.share.closed', entityType: 'abdm_share', entityId: id, orgId: access.orgId, actorUserId: userId }, client)
    return this.detail(access, id)
  }

  private async settleHeld(tx: Tx, id: string, counterId: string, patientId: string, outcome: string) {
    // The person may already have an open entry at this counter from another scan; keep that one.
    const open = await tx.abdmShare.findFirst({ where: { counterId, patientId, status: { not: 'closed' } }, select: { id: true } })
    await tx.abdmShare.update({
      where: { id },
      data: open ? { status: 'closed', closedAt: new Date(), outcome: 'repeat', heldReason: null } : { patientId, outcome, status: 'waiting', heldReason: null },
    })
  }

  private async scoped(access: AccessContext, id: string) {
    const row = await this.prisma.abdmShare.findFirst({ where: { id, orgId: access.orgId }, select: { ...shareSelect, profile: true } })
    if (!row || (access.branchScope !== 'all' && !access.branchScope.includes(row.branchId))) throw notFound('Scan & Share entry not found.')
    return row
  }
}
