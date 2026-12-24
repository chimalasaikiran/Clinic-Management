import { Injectable } from '@nestjs/common'
import { AppError, conflict, notFound } from '../../common/errors/app-error'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { PrismaService } from '../../database/prisma.service'
import { AbhaFlowsService, patientActor } from './abha-flows.service'
import { AbhaLinksService } from './abha-links.service'
import type { OtpSystem } from './abha.logic'

// The patient app verifies an ABHA the patient already has; creating one needs Aadhaar and a consent explained at
// the clinic desk, so it is not offered here.
export const PATIENT_ABHA_KINDS = ['login_abha_number', 'login_abha_address', 'find_mobile'] as const
export type PatientAbhaKind = (typeof PATIENT_ABHA_KINDS)[number]

export interface PatientStartInput {
  orgId: string
  kind: PatientAbhaKind
  abhaNumber?: string
  abhaAddress?: string
  mobile?: string
  otpSystem?: OtpSystem
}

// No membership has this id, so care scope gives no practitioner limit; the record is already fixed by the link.
const NO_MEMBERSHIP = '00000000-0000-0000-0000-000000000000'

// A patient acting on their own record at one clinic. The record comes from the account's active link, never from the
// request, so the organisation-wide scope only lets the shared ABHA code find that one record.
const patientAccess = (orgId: string): AccessContext => ({ orgId, membershipId: NO_MEMBERSHIP, permissions: new Set<string>(), branchScope: 'all' })

const OTHER_RECORD = 'This ABHA is already linked to another record at this clinic. Please ask the clinic desk to check it.'

type FlowView = Awaited<ReturnType<AbhaFlowsService['view']>>

// A patient verifying their own ABHA in the patient app, one clinic record at a time. They see their own ABHA
// details and never another record: an ABHA already on someone else's record is reported without naming it.
@Injectable()
export class PatientAbhaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly flows: AbhaFlowsService,
    private readonly links: AbhaLinksService,
  ) {}

  // Each clinic record the account can read, with the ABHA verified on it.
  async records(accountId: string) {
    const rows = await this.prisma.patientLink.findMany({
      where: { accountId, revokedAt: null, organisation: { status: { not: 'suspended' } } },
      orderBy: { verifiedAt: 'asc' },
      select: {
        orgId: true,
        patientId: true,
        organisation: { select: { displayName: true } },
        patient: { select: { fullName: true, mrn: true } },
      },
    })
    if (!rows.length) return []
    const abha = await this.prisma.patientAbhaLink.findMany({
      where: { unlinkedAt: null, OR: rows.map((row) => ({ orgId: row.orgId, patientId: row.patientId })) },
      select: { orgId: true, patientId: true, abhaNumber: true, abhaAddress: true, kycVerified: true, source: true, linkedAt: true },
    })
    return rows.map((row) => {
      const current = abha.find((link) => link.orgId === row.orgId && link.patientId === row.patientId)
      return {
        orgId: row.orgId,
        clinic: row.organisation.displayName,
        fullName: row.patient.fullName,
        mrn: row.patient.mrn,
        abha: current ? { abhaNumber: current.abhaNumber, abhaAddress: current.abhaAddress, kycVerified: current.kycVerified, source: current.source, linkedAt: current.linkedAt } : null,
      }
    })
  }

  // For each clinic record: who was given the patient's records through ABDM and what was sent to them, and which
  // records the clinic asked other facilities for. Approving or revoking happens in the patient's ABHA app, so this is
  // read-only, and it never carries record contents, consent bodies or staff registration numbers.
  async sharing(accountId: string) {
    const rows = await this.prisma.patientLink.findMany({
      where: { accountId, revokedAt: null, organisation: { status: { not: 'suspended' } } },
      orderBy: { verifiedAt: 'asc' },
      select: { orgId: true, patientId: true, organisation: { select: { displayName: true } } },
    })
    return Promise.all(rows.map(async ({ orgId, patientId, organisation }) => {
      const [consents, disclosures, requests] = await Promise.all([
        this.prisma.abdmConsent.findMany({
          where: { orgId, patientId },
          orderBy: { grantedAt: 'desc' },
          take: 100,
          select: { id: true, status: true, hiTypes: true, dateFrom: true, dateTo: true, eraseAt: true, purposeText: true, hiuName: true, requesterName: true, grantedAt: true, endedAt: true },
        }),
        this.prisma.abdmDisclosure.findMany({
          where: { orgId, patientId },
          orderBy: { createdAt: 'desc' },
          take: 500,
          select: { consentRowId: true, hiType: true, status: true, createdAt: true, encounter: { select: { signedAt: true } } },
        }),
        this.prisma.abdmConsentRequest.findMany({
          where: { orgId, patientId },
          orderBy: { createdAt: 'desc' },
          take: 100,
          select: {
            id: true, branchId: true, requesterName: true, hiTypes: true, dateFrom: true, dateTo: true, eraseAt: true, status: true, createdAt: true, decidedAt: true,
            artefacts: { orderBy: { createdAt: 'asc' }, select: { id: true, hipName: true, status: true, hiTypes: true, eraseAt: true, _count: { select: { records: true } } } },
          },
        }),
      ])
      const branches = requests.length
        ? await this.prisma.branch.findMany({ where: { orgId, id: { in: [...new Set(requests.map((r) => r.branchId))] } }, select: { id: true, name: true } })
        : []
      return {
        orgId,
        clinic: organisation.displayName,
        shared: consents.map(({ id, ...consent }) => ({
          id,
          ...consent,
          sent: disclosures
            .filter((d) => d.consentRowId === id)
            .map((d) => ({ hiType: d.hiType, status: d.status, sentAt: d.createdAt, visitDate: d.encounter.signedAt })),
        })),
        requested: requests.map(({ branchId, artefacts, ...request }) => ({
          ...request,
          branch: branches.find((b) => b.id === branchId)?.name ?? null,
          facilities: artefacts.map(({ _count, ...artefact }) => ({ ...artefact, records: _count.records })),
        })),
      }
    }))
  }

  async start(accountId: string, input: PatientStartInput, client: ClientInfo) {
    const patientId = await this.ownRecord(accountId, input.orgId)
    const { orgId, ...rest } = input
    const view = await this.flows.start(patientAccess(orgId), patientActor(accountId), { ...rest, patientId }, client)
    return this.shape(view)
  }

  async get(accountId: string, flowId: string) {
    const { access } = await this.ownFlow(accountId, flowId)
    return this.shape(await this.flows.view(access, patientActor(accountId), flowId))
  }

  async requestOtp(accountId: string, flowId: string, input: { otpSystem?: OtpSystem; index?: number }) {
    const { access } = await this.ownFlow(accountId, flowId)
    return this.shape(await this.flows.requestOtp(access, patientActor(accountId), flowId, input))
  }

  async resend(accountId: string, flowId: string) {
    const { access } = await this.ownFlow(accountId, flowId)
    return this.shape(await this.flows.resend(access, patientActor(accountId), flowId))
  }

  async verify(accountId: string, flowId: string, otp: string) {
    const { access } = await this.ownFlow(accountId, flowId)
    return this.shape(await this.flows.verify(access, patientActor(accountId), flowId, { otp }))
  }

  async choose(accountId: string, flowId: string, abhaNumber: string) {
    const { access } = await this.ownFlow(accountId, flowId)
    return this.shape(await this.flows.choose(access, patientActor(accountId), flowId, abhaNumber))
  }

  // Links the verified ABHA to the record the journey was started for: the patient's own, never one they name.
  async link(accountId: string, flowId: string, client: ClientInfo) {
    const { access, patientId } = await this.ownFlow(accountId, flowId)
    await this.links.link(access, patientActor(accountId), flowId, patientId, client).catch((error: unknown) => {
      // The desk's version of this error names the other record; the patient is told only that one exists.
      if (error instanceof AppError && error.code === 'ABHA_ALREADY_LINKED') throw conflict('ABHA_ALREADY_LINKED', OTHER_RECORD)
      throw error
    })
    return (await this.records(accountId)).find((record) => record.orgId === access.orgId) ?? null
  }

  private async ownRecord(accountId: string, orgId: string) {
    const link = await this.prisma.patientLink.findFirst({
      where: { accountId, orgId, revokedAt: null, organisation: { status: { not: 'suspended' } } },
      select: { patientId: true },
    })
    if (!link) throw notFound('This clinic record is not linked to your account.')
    return link.patientId
  }

  // The journey must be the account's own, and the record it was started for must still be linked to the account.
  private async ownFlow(accountId: string, flowId: string) {
    const row = await this.prisma.abhaFlow.findFirst({ where: { id: flowId, patientAccountId: accountId }, select: { orgId: true, patientId: true } })
    if (!row?.patientId) throw notFound('ABHA journey not found.')
    const patientId = await this.ownRecord(accountId, row.orgId)
    if (patientId !== row.patientId) throw notFound('ABHA journey not found.')
    return { access: patientAccess(row.orgId), patientId }
  }

  // Only what the patient's own screens need: no other record is named, and desk-only steps are left out.
  private shape(view: FlowView) {
    const { id, kind, step, expiresAt, message, maskedMobile, otp, methods, accounts, profile, patient, linkedTo } = view
    return {
      id, kind, step, expiresAt, message, maskedMobile, otp, methods, accounts, profile,
      // Whether the verified ABHA is already on this record, on another record at the clinic (not named), or on none.
      linked: linkedTo ? (linkedTo.id === patient?.id ? 'this_record' : 'another_record') : null,
    }
  }
}
