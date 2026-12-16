import { Inject, Injectable } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, notFound, unprocessable } from '../../common/errors/app-error'
import { LiveService } from '../../common/realtime/live.service'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { ENV, Env } from '../../config/env'
import { PrismaService, Tx } from '../../database/prisma.service'
import { Prisma } from '../../generated/prisma/client'
import { PatientsService } from '../patients/patients.service'
import { CareScopeService } from '../scheduling/care-scope.service'
import { localDate } from '../scheduling/clinic-time'
import { maskNumber } from './claims.logic'
import { documentSelect, documentView, readUpload } from './documents'
import { MAX_DOCUMENTS } from './insurance.constants'
import type { CreatePolicyInput, PolicyRegisterQuery, UpdatePolicyInput } from './insurance.schemas'

const policySelect = {
  id: true, patientId: true, policyNumber: true, memberId: true, holderName: true, relationship: true, startDate: true, expiryDate: true, sumInsured: true, availableCover: true, policyType: true,
  cashless: true, reimbursement: true, verification: true, verifiedAt: true, archivedAt: true, version: true, createdAt: true, updatedAt: true,
  insurer: { select: { id: true, name: true } },
  tpa: { select: { id: true, name: true } },
  verifiedBy: { select: { fullName: true } },
  createdBy: { select: { fullName: true } },
  documents: { select: documentSelect, orderBy: { createdAt: 'desc' } },
} as const satisfies Prisma.PatientInsurancePolicySelect

type PolicyRow = Prisma.PatientInsurancePolicyGetPayload<{ select: typeof policySelect }>

const isoDay = (date: Date) => date.toISOString().slice(0, 10)
const asDate = (day: string) => new Date(`${day}T00:00:00Z`)
const isDuplicate = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'

// People who work with policies and claims need the whole number; everyone else sees its last digits.
export const seesFullNumber = (access: AccessContext) => ['insurance.policies', 'insurance.claims', 'insurance.process'].some((permission) => access.permissions.has(permission))

// Patients' insurance policies. Every read and change first finds the patient through PatientsService, so a
// therapist only reaches the patients booked with them.
@Injectable()
export class PoliciesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly patients: PatientsService,
    private readonly careScope: CareScopeService,
    private readonly audit: AuditService,
    private readonly live: LiveService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private view(access: AccessContext, row: PolicyRow) {
    const { documents, startDate, expiryDate, sumInsured, availableCover, verifiedBy, createdBy, policyNumber, memberId, ...rest } = row
    const full = seesFullNumber(access)
    return {
      ...rest,
      policyNumber: full ? policyNumber : maskNumber(policyNumber),
      memberId: memberId && !full ? maskNumber(memberId) : memberId,
      startDate: isoDay(startDate),
      expiryDate: isoDay(expiryDate),
      expired: isoDay(expiryDate) < localDate(new Date(), this.env.CLINIC_TIMEZONE),
      sumInsured: Number(sumInsured),
      availableCover: availableCover === null ? null : Number(availableCover),
      verifiedBy: verifiedBy?.fullName ?? null,
      createdBy: createdBy.fullName,
      documents: documents.map(documentView),
    }
  }

  async list(access: AccessContext, patientId: string) {
    await this.patients.get(access, patientId)
    const rows = await this.prisma.patientInsurancePolicy.findMany({ where: { orgId: access.orgId, patientId }, select: policySelect, orderBy: [{ expiryDate: 'desc' }, { createdAt: 'desc' }] })
    return rows.map((row) => this.view(access, row))
  }

  // Every policy of the clinic whose patient this person may see, soonest to expire first.
  async register(access: AccessContext, query: PolicyRegisterQuery) {
    const scope = await this.careScope.resolve(access)
    const today = asDate(localDate(new Date(), this.env.CLINIC_TIMEZONE))
    const states = {
      active: { archivedAt: null, verification: 'verified', startDate: { lte: today }, expiryDate: { gte: today } },
      pending: { archivedAt: null, verification: 'pending', expiryDate: { gte: today } },
      expired: { archivedAt: null, expiryDate: { lt: today } },
      archived: { archivedAt: { not: null } },
    } satisfies Record<string, Prisma.PatientInsurancePolicyWhereInput>
    const contains = { contains: query.query, mode: 'insensitive' } as const
    const where: Prisma.PatientInsurancePolicyWhereInput = {
      AND: [
        { orgId: access.orgId, insurerId: query.insurerId, tpaId: query.tpaId },
        query.state ? states[query.state] : { archivedAt: null },
        scope.patients === 'all' ? {} : { patient: { appointments: { some: { practitionerId: scope.patients.practitionerId } } } },
        // Only people who see whole policy numbers can search by them.
        query.query ? { OR: [{ patient: { OR: [{ fullName: contains }, { mrn: contains }] } }, ...(seesFullNumber(access) ? [{ policyNumber: contains }] : [])] } : {},
      ],
    }
    const [total, rows] = await Promise.all([
      this.prisma.patientInsurancePolicy.count({ where }),
      this.prisma.patientInsurancePolicy.findMany({
        where,
        orderBy: [{ expiryDate: 'asc' }, { id: 'asc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true, policyNumber: true, policyType: true, startDate: true, expiryDate: true, verification: true, archivedAt: true, cashless: true, reimbursement: true,
          patient: { select: { id: true, mrn: true, fullName: true } }, insurer: { select: { id: true, name: true } }, tpa: { select: { id: true, name: true } },
        },
      }),
    ])
    const items = rows.map(({ policyNumber, startDate, expiryDate, ...row }) => ({ ...row, policyNumber: seesFullNumber(access) ? policyNumber : maskNumber(policyNumber), startDate: isoDay(startDate), expiryDate: isoDay(expiryDate), expired: expiryDate < today }))
    return { items, total, page: query.page, pageSize: query.pageSize }
  }

  async create(access: AccessContext, actorUserId: string, input: CreatePolicyInput, client: ClientInfo) {
    await this.patients.get(access, input.patientId)
    await this.assertPartners(access.orgId, input.insurerId, input.tpaId)
    const { startDate, expiryDate, ...fields } = input
    const id = await this.unique(async (tx) => {
      const created = await tx.patientInsurancePolicy.create({ data: { ...fields, startDate: asDate(startDate), expiryDate: asDate(expiryDate), orgId: access.orgId, createdById: actorUserId }, select: { id: true } })
      await this.record(access, actorUserId, 'insurance.policy_added', created.id, {}, client, tx)
      return created.id
    })
    await this.changedLive(access.orgId, id)
    return this.get(access, id)
  }

  async update(access: AccessContext, id: string, actorUserId: string, input: UpdatePolicyInput, client: ClientInfo) {
    const current = await this.find(access, id)
    if (current.archivedAt) throw this.archived()
    const { version, startDate, expiryDate, ...fields } = input
    // A partner switched off since stays on the policies that already name it.
    await this.assertPartners(access.orgId, input.insurerId === current.insurer.id ? null : input.insurerId, input.tpaId === current.tpa?.id ? null : input.tpaId)
    const before: Record<string, unknown> = {
      ...current, insurerId: current.insurer.id, tpaId: current.tpa?.id ?? null, startDate: isoDay(current.startDate), expiryDate: isoDay(current.expiryDate),
      sumInsured: Number(current.sumInsured), availableCover: current.availableCover === null ? null : Number(current.availableCover),
    }
    const changed = Object.entries({ ...fields, startDate, expiryDate }).filter(([key, value]) => before[key] !== value).map(([key]) => key)
    // What was checked with the insurer no longer holds once the policy's own details change.
    const reverify = current.verification === 'verified' && changed.some((key) => key !== 'availableCover')
    await this.unique(async (tx) => {
      const { count } = await tx.patientInsurancePolicy.updateMany({
        where: { id, orgId: access.orgId, version },
        data: { ...fields, startDate: asDate(startDate), expiryDate: asDate(expiryDate), updatedById: actorUserId, version: { increment: 1 }, ...(reverify ? { verification: 'pending' as const, verifiedAt: null, verifiedById: null } : {}) },
      })
      if (count === 0) throw this.stale()
      // Names of the changed fields only, so policy numbers stay out of the audit log.
      await this.record(access, actorUserId, 'insurance.policy_updated', id, { changed }, client, tx)
    })
    await this.changedLive(access.orgId, id)
    return this.get(access, id)
  }

  async verify(access: AccessContext, id: string, actorUserId: string, verified: boolean, version: number, client: ClientInfo) {
    if ((await this.find(access, id)).archivedAt) throw this.archived()
    const state = verified ? { verification: 'verified' as const, verifiedAt: new Date(), verifiedById: actorUserId } : { verification: 'pending' as const, verifiedAt: null, verifiedById: null }
    return this.change(access, id, actorUserId, version, state, verified ? 'insurance.policy_verified' : 'insurance.policy_unverified', client)
  }

  async archive(access: AccessContext, id: string, actorUserId: string, archived: boolean, version: number, client: ClientInfo) {
    await this.find(access, id)
    return this.change(access, id, actorUserId, version, { archivedAt: archived ? new Date() : null }, archived ? 'insurance.policy_archived' : 'insurance.policy_restored', client)
  }

  async history(access: AccessContext, id: string) {
    await this.find(access, id)
    const entries = await this.prisma.auditLog.findMany({ where: { orgId: access.orgId, entityType: 'insurance_policy', entityId: id }, orderBy: { id: 'desc' }, take: 100, select: { id: true, action: true, details: true, occurredAt: true, actorUserId: true } })
    const people = await this.prisma.user.findMany({ where: { id: { in: [...new Set(entries.flatMap((entry) => entry.actorUserId ?? []))] } }, select: { id: true, fullName: true } })
    return entries.map((entry) => ({ id: entry.id.toString(), action: entry.action, details: entry.details, at: entry.occurredAt, by: people.find((person) => person.id === entry.actorUserId)?.fullName ?? null }))
  }

  async addDocument(access: AccessContext, id: string, actorUserId: string, kind: string, body: unknown, fileName: string | undefined, client: ClientInfo) {
    const policy = await this.find(access, id)
    if (policy.documents.length >= MAX_DOCUMENTS) throw unprocessable('TOO_MANY_DOCUMENTS', `A policy holds at most ${MAX_DOCUMENTS} documents.`)
    const file = readUpload(body, fileName)
    await this.prisma.transaction(async (tx) => {
      await tx.insurancePolicyDocument.create({ data: { ...file, policyId: id, kind, createdById: actorUserId }, select: { id: true } })
      await this.record(access, actorUserId, 'insurance.policy_document_added', id, { kind }, client, tx)
    })
    return this.get(access, id)
  }

  async document(access: AccessContext, documentId: string) {
    const row = await this.prisma.insurancePolicyDocument.findFirst({ where: { id: documentId, policy: { orgId: access.orgId } }, select: { fileName: true, mimeType: true, data: true, policy: { select: { patientId: true } } } })
    if (!row) throw notFound('Document not found.')
    await this.patients.get(access, row.policy.patientId)
    return row
  }

  async removeDocument(access: AccessContext, id: string, documentId: string, actorUserId: string, client: ClientInfo) {
    const document = (await this.find(access, id)).documents.find((entry) => entry.id === documentId)
    if (!document) throw notFound('Document not found.')
    await this.prisma.transaction(async (tx) => {
      await tx.insurancePolicyDocument.deleteMany({ where: { id: documentId, policyId: id } })
      await this.record(access, actorUserId, 'insurance.policy_document_removed', id, { kind: document.kind, fileName: document.fileName }, client, tx)
    })
    return this.get(access, id)
  }

  private async get(access: AccessContext, id: string) {
    return this.view(access, await this.find(access, id))
  }

  private async find(access: AccessContext, id: string) {
    const row = await this.prisma.patientInsurancePolicy.findFirst({ where: { id, orgId: access.orgId }, select: policySelect })
    if (!row) throw notFound('Policy not found.')
    await this.patients.get(access, row.patientId)
    return row
  }

  private async change(access: AccessContext, id: string, actorUserId: string, version: number, data: Prisma.PatientInsurancePolicyUncheckedUpdateManyInput, action: string, client: ClientInfo) {
    await this.prisma.transaction(async (tx) => {
      const { count } = await tx.patientInsurancePolicy.updateMany({ where: { id, orgId: access.orgId, version }, data: { ...data, updatedById: actorUserId, version: { increment: 1 } } })
      if (count === 0) throw this.stale()
      await this.record(access, actorUserId, action, id, {}, client, tx)
    })
    await this.changedLive(access.orgId, id)
    return this.get(access, id)
  }

  private changedLive(orgId: string, entityId: string) {
    return this.live.publish([{ topic: 'insurance', orgId, entityId }])
  }

  private async assertPartners(orgId: string, insurerId: string | null, tpaId: string | null) {
    const [insurer, tpa] = await Promise.all([
      insurerId ? this.prisma.insurancePartner.count({ where: { id: insurerId, orgId, type: 'insurer', active: true } }) : 1,
      tpaId ? this.prisma.insurancePartner.count({ where: { id: tpaId, orgId, type: 'tpa', active: true } }) : 1,
    ])
    if (!insurer) throw unprocessable('INSURER_UNKNOWN', 'Choose an insurer the clinic works with.')
    if (!tpa) throw unprocessable('TPA_UNKNOWN', 'Choose a TPA the clinic works with.')
  }

  // Runs the write in a transaction and turns the database's "already exists" into a message.
  private async unique<T>(work: (tx: Tx) => Promise<T>) {
    try {
      return await this.prisma.transaction(work)
    } catch (error) {
      if (isDuplicate(error)) throw conflict('POLICY_EXISTS', 'This patient already has a policy with this insurer and number. It may be archived.')
      throw error
    }
  }

  private record(access: AccessContext, actorUserId: string, action: string, id: string, details: Prisma.InputJsonObject, client: ClientInfo, tx: Tx) {
    return this.audit.record({ action, entityType: 'insurance_policy', entityId: id, orgId: access.orgId, actorUserId, details }, client, tx)
  }

  private stale() {
    return conflict('POLICY_CHANGED', 'Someone else changed this policy. Reload it and try again.')
  }

  private archived() {
    return conflict('POLICY_ARCHIVED', 'Restore this policy before changing it.')
  }
}
