import { Inject, Injectable } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, forbidden, notFound, unprocessable } from '../../common/errors/app-error'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { ENV, Env } from '../../config/env'
import { CountersRepository, formatNumber } from '../../database/counters.repository'
import { Db, PrismaService, Tx } from '../../database/prisma.service'
import type { ClaimStatus, Prisma } from '../../generated/prisma/client'
import { rupees, toPaise } from '../billing/money'
import { CareScopeService } from '../scheduling/care-scope.service'
import { localDate, zonedInstant } from '../scheduling/clinic-time'
import { AgreementFacts, agreementIssues, canMove, claimableAmount, claimMethods, claimTotals, InvoiceFacts, maskNumber, nextStatuses, PolicyFacts, policyIssues } from './claims.logic'
import { documentSelect, documentView, readUpload } from './documents'
import { ClaimMethod, MAX_DOCUMENTS, MAX_EXPORT_ROWS, TREATMENT_DOCUMENT_KINDS } from './insurance.constants'
import type { ClaimFilter, ClaimListQuery, ClaimReferencesInput, ClaimSearch, ClaimStatusInput, CreateClaimInput, UpdateClaimInput } from './insurance.schemas'
import { seesFullNumber } from './policies.service'

const named = { select: { id: true, name: true } } as const
const person = { select: { fullName: true } } as const

const rowSelect = {
  id: true, reference: true, status: true, method: true, treatment: true, invoiceAmount: true, requestedAmount: true, approvedAmount: true, patientResponsibility: true, settledAmount: true,
  submittedOn: true, decidedOn: true, settledOn: true, createdAt: true, version: true,
  patient: { select: { id: true, mrn: true, fullName: true } },
  insurer: named,
  tpa: named,
  branch: named,
  invoice: { select: { id: true, reference: true, invoiceDate: true } },
} as const satisfies Prisma.InsuranceClaimSelect

const detailSelect = {
  ...rowSelect,
  policyId: true, agreementId: true, practitionerId: true, policyNumber: true, insurerReference: true, tpaReference: true, settlementReference: true, rejectionReason: true, queryDetails: true, staffNotes: true, updatedAt: true,
  nhcxPreauth: true, nhcxPreauthAmount: true, nhcxPreauthRef: true, nhcxPreauthNote: true, nhcxClaim: true, nhcxClaimNote: true,
  patient: { select: { id: true, mrn: true, fullName: true, mobile: true } },
  policy: { select: { id: true, holderName: true, relationship: true, startDate: true, expiryDate: true, sumInsured: true, policyType: true, verification: true, documents: { select: documentSelect, orderBy: { createdAt: 'desc' } } } },
  agreement: { select: { id: true, code: true, reference: true, startDate: true, endDate: true, status: true } },
  practitioner: { select: { id: true, displayName: true } },
  createdBy: person,
  updatedBy: person,
  documents: { select: documentSelect, orderBy: { createdAt: 'desc' } },
  history: { select: { id: true, fromStatus: true, toStatus: true, remarks: true, changedAt: true, changedBy: person }, orderBy: { changedAt: 'desc' } },
} as const satisfies Prisma.InsuranceClaimSelect

const invoiceSelect = {
  id: true, reference: true, invoiceDate: true, total: true, title: true, payer: true, patientId: true, branchId: true,
  patient: { select: { id: true, mrn: true, fullName: true } },
  branch: named,
  encounter: { select: { reference: true, practitionerId: true } },
  lines: { select: { name: true, note: true, total: true, service: { select: { category: true } } }, orderBy: { position: 'asc' } },
  allocations: { select: { amount: true } },
} as const satisfies Prisma.InvoiceSelect

type ClaimRow = Prisma.InsuranceClaimGetPayload<{ select: typeof rowSelect }>
type ClaimDetail = Prisma.InsuranceClaimGetPayload<{ select: typeof detailSelect }>
type InvoiceRow = Prisma.InvoiceGetPayload<{ select: typeof invoiceSelect }>

const isoDay = (date: Date) => date.toISOString().slice(0, 10)
const asDate = (day: string) => new Date(`${day}T00:00:00Z`)
const dayOrNull = (date: Date | null) => (date ? isoDay(date) : null)
const money = (value: Prisma.Decimal | null) => (value === null ? null : Number(value))
const inr = (paise: number) => `₹${rupees(paise).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`
const LIVE: ClaimStatus[] = ['draft', 'submitted', 'query', 'approved', 'settled']
// NHCX steps still with the insurer, or decided by it: the claim then follows the insurer's answers, not edits.
const WITH_INSURER = new Set(['sent', 'acknowledged', 'query'])
const nhcxLock = (claim: { nhcxPreauth: string | null; nhcxClaim: string | null }) =>
  (claim.nhcxClaim && claim.nhcxClaim !== 'failed') || (claim.nhcxPreauth && WITH_INSURER.has(claim.nhcxPreauth))

// Insurance claims, tracked by hand: staff submit on the insurer's or TPA's portal and record here what happened.
// A claim reads its invoice but never changes it, and recording a settlement does not record a payment.
@Injectable()
export class ClaimsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly careScope: CareScopeService,
    private readonly counters: CountersRepository,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  // ─── Reading ───────────────────────────────────────────────────────────────

  async list(access: AccessContext, query: ClaimListQuery) {
    const where = await this.where(access, query)
    const [total, rows] = await Promise.all([
      this.prisma.insuranceClaim.count({ where }),
      this.prisma.insuranceClaim.findMany({
        where,
        select: rowSelect,
        // Claims without a submission date or an approved amount come last either way.
        orderBy: [query.sort === 'submittedOn' || query.sort === 'approvedAmount' ? { [query.sort]: { sort: query.order, nulls: 'last' } } : { [query.sort]: query.order }, { id: 'desc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ])
    return { items: rows.map((row) => this.row(row)), page: query.page, pageSize: query.pageSize, total }
  }

  async export(access: AccessContext, query: ClaimSearch) {
    const rows = await this.prisma.insuranceClaim.findMany({ where: await this.where(access, query), select: rowSelect, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: MAX_EXPORT_ROWS + 1 })
    if (rows.length > MAX_EXPORT_ROWS) throw unprocessable('EXPORT_TOO_LARGE', `Narrow the filters: an export holds at most ${MAX_EXPORT_ROWS} claims.`)
    return rows.map((row) => this.row(row))
  }

  async summary(access: AccessContext, filter: ClaimFilter) {
    const where = await this.where(access, filter)
    const sums = { _count: { _all: true }, _sum: { requestedAmount: true, approvedAmount: true, settledAmount: true } } as const
    // The same figures for claims sent through NHCX, whose statuses the insurer confirmed; the rest were recorded by hand.
    const [groups, exchanged] = await Promise.all([
      this.prisma.insuranceClaim.groupBy({ by: ['status', 'method'], where, ...sums }),
      this.prisma.insuranceClaim.groupBy({ by: ['status', 'method'], where: { AND: [where, { nhcxClaim: { not: null } }, { nhcxClaim: { not: 'failed' } }] }, ...sums }),
    ])
    return { ...this.totals(groups), nhcx: this.totals(exchanged) }
  }

  async report(access: AccessContext, filter: ClaimFilter) {
    const where = await this.where(access, filter)
    const sums = { _count: { _all: true }, _sum: { requestedAmount: true, approvedAmount: true, settledAmount: true } } as const
    const [byInsurer, byTpa, byBranch, partners, branches] = await Promise.all([
      this.prisma.insuranceClaim.groupBy({ by: ['insurerId', 'status', 'method'], where, ...sums }),
      this.prisma.insuranceClaim.groupBy({ by: ['tpaId', 'status', 'method'], where, ...sums }),
      this.prisma.insuranceClaim.groupBy({ by: ['branchId', 'status', 'method'], where, ...sums }),
      this.prisma.insurancePartner.findMany({ where: { orgId: access.orgId }, select: { id: true, name: true } }),
      this.prisma.branch.findMany({ where: { orgId: access.orgId }, select: { id: true, name: true } }),
    ])
    const names = new Map([...partners, ...branches].map((entry) => [entry.id, entry.name]))
    const collect = <G extends Parameters<ClaimsService['totals']>[0][number]>(groups: G[], keyOf: (group: G) => string | null) =>
      [...new Set(groups.map(keyOf))]
        .map((id) => ({ id, name: id ? (names.get(id) ?? 'Unknown') : 'No TPA (direct with insurer)', ...this.totals(groups.filter((group) => keyOf(group) === id)) }))
        .sort((a, b) => b.counts.total - a.counts.total || a.name.localeCompare(b.name))
    return {
      totals: this.totals(byInsurer),
      insurers: collect(byInsurer, (group) => group.insurerId),
      tpas: collect(byTpa, (group) => group.tpaId),
      branches: collect(byBranch, (group) => group.branchId),
    }
  }

  async get(access: AccessContext, id: string) {
    return this.detail(access, await this.find(access, id))
  }

  // ─── Creating a claim from an invoice ──────────────────────────────────────

  // Invoices to claim from, newest first. Those with a live claim are left out.
  async invoices(access: AccessContext, query: { query: string; patientId?: string }) {
    const rows = await this.prisma.invoice.findMany({
      where: {
        AND: [
          await this.invoiceScope(access),
          { total: { gt: 0 }, insuranceClaims: { none: { status: { in: LIVE } } } },
          query.patientId ? { patientId: query.patientId } : {},
          query.query
            ? { OR: [{ reference: { contains: query.query, mode: 'insensitive' } }, { patient: { fullName: { contains: query.query, mode: 'insensitive' } } }, { patient: { mrn: { contains: query.query, mode: 'insensitive' } } }] }
            : {},
        ],
      },
      select: { ...invoiceSelect, patient: { select: { id: true, mrn: true, fullName: true, _count: { select: { insurancePolicies: { where: { archivedAt: null } } } } } } },
      orderBy: [{ invoiceDate: 'desc' }, { createdAt: 'desc' }],
      take: 20,
    })
    return rows.map(({ patient: { _count, ...patient }, ...row }) => ({ ...this.invoiceView({ ...row, patient }), policies: _count.insurancePolicies }))
  }

  // Everything the claim form offers for one invoice, with the reason each policy or agreement cannot be used.
  async options(access: AccessContext, invoiceId: string) {
    const invoice = await this.invoice(access, invoiceId)
    const [policies, live, practitioners] = await Promise.all([
      this.prisma.patientInsurancePolicy.findMany({ where: { orgId: access.orgId, patientId: invoice.patientId, archivedAt: null }, include: { insurer: named, tpa: named }, orderBy: { expiryDate: 'desc' } }),
      this.prisma.insuranceClaim.findFirst({ where: { invoiceId, status: { in: LIVE } }, select: { id: true, reference: true, status: true } }),
      this.prisma.practitioner.findMany({ where: { orgId: access.orgId, status: 'active' }, select: { id: true, displayName: true }, orderBy: { displayName: 'asc' } }),
    ])
    const agreements = await this.prisma.insuranceAgreement.findMany({
      where: { orgId: access.orgId, insurerId: { in: policies.map((policy) => policy.insurerId) }, status: { not: 'draft' } },
      include: { tpa: named, branches: { select: { branchId: true } } },
      orderBy: { endDate: 'desc' },
    })
    const today = this.today()
    const facts = this.invoiceFacts(invoice)
    return {
      invoice: this.invoiceView(invoice),
      openClaim: live,
      practitioners,
      practitionerId: invoice.encounter?.practitionerId ?? null,
      policies: policies.map((policy) => {
        const policyFacts = this.policyFacts(policy)
        return {
          id: policy.id, insurer: policy.insurer, tpa: policy.tpa, policyNumber: policy.policyNumber, expiryDate: isoDay(policy.expiryDate), verification: policy.verification,
          issues: policyIssues(policyFacts, facts.date, today),
          agreements: agreements
            .filter((agreement) => agreement.insurerId === policy.insurerId)
            .map((agreement) => {
              const agreementFacts = this.agreementFacts(agreement)
              return {
                id: agreement.id, code: agreement.code, reference: agreement.reference, tpa: agreement.tpa, endDate: isoDay(agreement.endDate),
                issues: agreementIssues(agreementFacts, policyFacts, facts, today),
                methods: claimMethods(agreementFacts, policyFacts).map((method) => ({ method, claimable: rupees(claimableAmount(facts, agreementFacts, method)) })),
              }
            }),
        }
      }),
    }
  }

  async create(access: AccessContext, actorUserId: string, input: CreateClaimInput, client: ClientInfo) {
    const { invoiceId, ...fields } = input
    await this.invoice(access, invoiceId)
    await this.assertPractitioner(access.orgId, fields.practitionerId)
    const id = await this.prisma.transaction(async (tx) => {
      const checked = await this.check(tx, access, invoiceId, fields)
      const reference = formatNumber('CLM-', await this.counters.next(tx, access.orgId, 'insurance_claim'))
      const claim = await tx.insuranceClaim.create({
        data: { ...fields, ...checked, orgId: access.orgId, reference, invoiceId, createdById: actorUserId, history: { create: { toStatus: 'draft', remarks: 'Claim created', changedById: actorUserId } } },
        select: { id: true },
      })
      await this.record(access, actorUserId, 'insurance.claim_created', claim.id, { reference }, client, tx)
      return claim.id
    })
    return this.get(access, id)
  }

  // Only a draft is edited; from submission on, the amounts are what the insurer was sent.
  async update(access: AccessContext, id: string, actorUserId: string, input: UpdateClaimInput, client: ClientInfo) {
    const current = await this.find(access, id)
    if (current.status !== 'draft') throw conflict('CLAIM_LOCKED', 'Only a draft claim can be edited.')
    if (nhcxLock(current)) throw conflict('NHCX_CLAIM', 'This claim is with the insurer through NHCX; it cannot be edited until the insurer answers.')
    const { version, ...fields } = input
    await this.assertPractitioner(access.orgId, fields.practitionerId)
    await this.prisma.transaction(async (tx) => {
      const checked = await this.check(tx, access, current.invoice.id, fields, id)
      await this.write(tx, access, id, version, 'draft', { ...fields, ...checked, updatedById: actorUserId })
      await this.record(access, actorUserId, 'insurance.claim_updated', id, {}, client, tx)
    })
    return this.get(access, id)
  }

  // A draft was never sent to anyone, so it can be discarded; this frees its invoice for another claim.
  async discard(access: AccessContext, id: string, actorUserId: string, client: ClientInfo) {
    const current = await this.find(access, id)
    if (nhcxLock(current) || current.nhcxPreauth === 'approved') throw conflict('NHCX_CLAIM', 'This claim was sent to the insurer through NHCX, so it cannot be discarded.')
    await this.prisma.transaction(async (tx) => {
      const { count } = await tx.insuranceClaim.deleteMany({ where: { id, orgId: access.orgId, status: 'draft' } })
      if (count === 0) throw conflict('CLAIM_LOCKED', 'Only a draft claim can be discarded.')
      await this.record(access, actorUserId, 'insurance.claim_discarded', id, { reference: current.reference, invoice: current.invoice.reference }, client, tx)
    })
  }

  // ─── Following a claim ─────────────────────────────────────────────────────

  async references(access: AccessContext, id: string, actorUserId: string, input: ClaimReferencesInput, client: ClientInfo) {
    const current = await this.find(access, id)
    const { version, ...fields } = input
    if (current.status !== 'draft' && !fields.insurerReference && !fields.tpaReference) throw unprocessable('REFERENCE_REQUIRED', 'A submitted claim keeps at least one insurer or TPA reference.')
    await this.prisma.transaction(async (tx) => {
      await this.write(tx, access, id, version, current.status, { ...fields, updatedById: actorUserId })
      await this.record(access, actorUserId, 'insurance.claim_references_updated', id, {}, client, tx)
    })
    return this.get(access, id)
  }

  async move(access: AccessContext, id: string, actorUserId: string, input: ClaimStatusInput, client: ClientInfo) {
    const current = await this.find(access, id)
    if (!canMove(current.status, input.to)) throw conflict('INVALID_STATUS_CHANGE', `A claim that is ${current.status} cannot become ${input.to}.`)
    // A claim sent through NHCX moves on the insurer's answers. The settlement is still recorded by hand.
    if (current.nhcxClaim && current.nhcxClaim !== 'failed' && input.to !== 'settled') throw conflict('NHCX_CLAIM', 'This claim was sent through NHCX: its status changes when the insurer answers.')
    const change = this.change(current, input)
    await this.prisma.transaction(async (tx) => {
      // The agreement or policy may have ended since the draft was written.
      if (current.status === 'draft') {
        await this.check(tx, access, current.invoice.id, { policyId: current.policyId, agreementId: current.agreementId, method: current.method as ClaimMethod, requestedAmount: Number(current.requestedAmount) }, id)
      }
      await this.write(tx, access, id, input.version, current.status, { ...change, status: input.to, updatedById: actorUserId })
      await tx.insuranceClaimStatusHistory.create({ data: { claimId: id, fromStatus: current.status, toStatus: input.to, remarks: input.remarks || this.defaultRemarks(input), changedById: actorUserId } })
      await this.record(access, actorUserId, `insurance.claim_${input.to}`, id, { reference: current.reference, from: current.status }, client, tx)
    })
    return this.get(access, id)
  }

  // Whether a draft can go to the insurer as it stands: the same checks as submitting it by hand. For NHCX.
  async assertSendable(access: AccessContext, id: string) {
    const current = await this.find(access, id)
    if (current.status !== 'draft') throw conflict('CLAIM_LOCKED', 'Only a draft claim can be sent to the insurer.')
    await this.prisma.transaction(async (tx) => {
      await this.check(tx, access, current.invoice.id, { policyId: current.policyId, agreementId: current.agreementId, method: current.method as ClaimMethod, requestedAmount: Number(current.requestedAmount) }, id)
    })
    return current
  }

  // ─── Documents ─────────────────────────────────────────────────────────────

  async addDocument(access: AccessContext, id: string, actorUserId: string, kind: string, body: unknown, fileName: string | undefined, client: ClientInfo) {
    const worksClaims = access.permissions.has('insurance.claims') || access.permissions.has('insurance.process')
    if (!worksClaims && !TREATMENT_DOCUMENT_KINDS.includes(kind)) throw forbidden('PERMISSION_DENIED', 'Your role can only add treatment documents to a claim.')
    const claim = await this.find(access, id)
    if (claim.documents.length >= MAX_DOCUMENTS) throw unprocessable('TOO_MANY_DOCUMENTS', `A claim holds at most ${MAX_DOCUMENTS} documents.`)
    const file = readUpload(body, fileName)
    await this.prisma.transaction(async (tx) => {
      await tx.insuranceClaimDocument.create({ data: { ...file, claimId: id, kind, createdById: actorUserId }, select: { id: true } })
      await this.record(access, actorUserId, 'insurance.claim_document_added', id, { kind }, client, tx)
    })
    return this.get(access, id)
  }

  async document(access: AccessContext, documentId: string) {
    const row = await this.prisma.insuranceClaimDocument.findFirst({ where: { id: documentId, claim: await this.scope(access) }, select: { fileName: true, mimeType: true, data: true } })
    if (!row) throw notFound('Document not found.')
    return row
  }

  async removeDocument(access: AccessContext, id: string, documentId: string, actorUserId: string, client: ClientInfo) {
    const claim = await this.find(access, id)
    const document = claim.documents.find((entry) => entry.id === documentId)
    if (!document) throw notFound('Document not found.')
    if (claim.status !== 'draft' && claim.status !== 'query') throw conflict('CLAIM_LOCKED', 'Documents can be removed only while the claim is a draft or has an open query.')
    await this.prisma.transaction(async (tx) => {
      await tx.insuranceClaimDocument.deleteMany({ where: { id: documentId, claimId: id } })
      await this.record(access, actorUserId, 'insurance.claim_document_removed', id, { kind: document.kind, fileName: document.fileName }, client, tx)
    })
    return this.get(access, id)
  }

  // ─── Rules ─────────────────────────────────────────────────────────────────

  // What each new status records, after checking it against what the claim already holds.
  private change(current: ClaimDetail, input: ClaimStatusInput): Prisma.InsuranceClaimUncheckedUpdateManyInput {
    const requested = toPaise(current.requestedAmount)
    switch (input.to) {
      case 'submitted': {
        const insurerReference = input.insurerReference ?? current.insurerReference
        const tpaReference = input.tpaReference ?? current.tpaReference
        if (!insurerReference && !tpaReference) throw unprocessable('REFERENCE_REQUIRED', 'Enter the claim reference the insurer or TPA gave you.')
        // A claim sent back after a query keeps the day it was first submitted.
        if (current.submittedOn) return { insurerReference, tpaReference }
        const submittedOn = input.submittedOn ?? this.today()
        this.assertDay(submittedOn, isoDay(current.invoice.invoiceDate), 'The claim cannot be submitted before its invoice date.')
        return { insurerReference, tpaReference, submittedOn: asDate(submittedOn) }
      }
      case 'query':
        return { queryDetails: input.queryDetails }
      case 'approved': {
        this.assertDay(input.decidedOn, isoDay(current.submittedOn!), 'The approval cannot be before the submission.')
        const approved = toPaise(input.approvedAmount)
        if (approved > requested) throw unprocessable('APPROVED_TOO_HIGH', `The approved amount cannot be more than the ${inr(requested)} requested.`)
        const remainder = toPaise(current.invoiceAmount) - approved
        if (input.patientResponsibility !== null && toPaise(input.patientResponsibility) > remainder) throw unprocessable('PATIENT_SHARE_TOO_HIGH', `The patient’s share cannot be more than the ${inr(remainder)} left on the invoice.`)
        return { approvedAmount: input.approvedAmount, patientResponsibility: input.patientResponsibility, decidedOn: asDate(input.decidedOn) }
      }
      case 'rejected':
        this.assertDay(input.decidedOn, isoDay(current.submittedOn!), 'The rejection cannot be before the submission.')
        return { rejectionReason: input.rejectionReason, decidedOn: asDate(input.decidedOn) }
      case 'settled': {
        this.assertDay(input.settledOn, isoDay(current.decidedOn!), 'The settlement cannot be before the approval.')
        const approved = toPaise(current.approvedAmount!)
        const settled = toPaise(input.settledAmount)
        if (settled > approved) throw unprocessable('SETTLED_TOO_HIGH', `The amount received cannot be more than the ${inr(approved)} approved.`)
        if (settled < approved && !input.remarks) throw unprocessable('SHORTFALL_UNEXPLAINED', `The amount is ${inr(approved - settled)} less than approved. Explain the difference in the remarks, for example TDS.`)
        return { settledAmount: input.settledAmount, settledOn: asDate(input.settledOn), settlementReference: input.settlementReference }
      }
    }
  }

  private defaultRemarks(input: ClaimStatusInput) {
    if (input.to === 'query') return input.queryDetails
    if (input.to === 'rejected') return input.rejectionReason
    return ''
  }

  private assertDay(day: string, earliest: string, tooEarly: string) {
    if (day > this.today()) throw unprocessable('DATE_IN_FUTURE', 'The date cannot be in the future.')
    if (day < earliest) throw unprocessable('DATE_TOO_EARLY', tooEarly)
  }

  // Whether this policy and agreement can claim this amount from this invoice. Runs inside the transaction that
  // saves the claim: the invoice lock stops a second claim, and the agreement lock stops it ending meanwhile.
  private async check(tx: Tx, access: AccessContext, invoiceId: string, input: { policyId: string; agreementId: string; method: ClaimMethod; requestedAmount: number }, claimId?: string) {
    await tx.$queryRaw`select id from invoices where id = ${invoiceId}::uuid for update`
    await tx.$queryRaw`select id from insurance_agreements where id = ${input.agreementId}::uuid for share`
    const [invoice, policy, agreement, live] = await Promise.all([
      tx.invoice.findFirstOrThrow({ where: { id: invoiceId, orgId: access.orgId }, select: invoiceSelect }),
      tx.patientInsurancePolicy.findFirst({ where: { id: input.policyId, orgId: access.orgId } }),
      tx.insuranceAgreement.findFirst({ where: { id: input.agreementId, orgId: access.orgId }, include: { branches: { select: { branchId: true } } } }),
      tx.insuranceClaim.findFirst({ where: { invoiceId, status: { in: LIVE }, ...(claimId ? { id: { not: claimId } } : {}) }, select: { reference: true } }),
    ])
    if (live) throw conflict('INVOICE_CLAIMED', `${invoice.reference} already has the claim ${live.reference}.`)
    if (!policy || policy.patientId !== invoice.patientId) throw unprocessable('POLICY_UNKNOWN', 'Choose an insurance policy of this patient.')
    if (!agreement) throw unprocessable('AGREEMENT_UNKNOWN', 'Choose an insurance agreement of this clinic.')

    const facts = this.invoiceFacts(invoice)
    const policyFacts = this.policyFacts(policy)
    const agreementFacts = this.agreementFacts(agreement)
    const [policyIssue] = policyIssues(policyFacts, facts.date, this.today())
    if (policyIssue) throw unprocessable('POLICY_NOT_USABLE', policyIssue)
    const [agreementIssue] = agreementIssues(agreementFacts, policyFacts, facts, this.today())
    if (agreementIssue) throw unprocessable('AGREEMENT_NOT_USABLE', agreementIssue)
    if (!claimMethods(agreementFacts, policyFacts).includes(input.method)) throw unprocessable('METHOD_NOT_ALLOWED', `The policy and agreement do not both allow ${input.method} claims.`)
    const most = claimableAmount(facts, agreementFacts, input.method)
    if (toPaise(input.requestedAmount) > most) {
      throw unprocessable('AMOUNT_TOO_HIGH', most === 0 ? 'Nothing is left to pay on this invoice, so it cannot be claimed cashless.' : `At most ${inr(most)} of this invoice can be claimed this way.`)
    }
    return { patientId: invoice.patientId, branchId: invoice.branchId, insurerId: agreement.insurerId, tpaId: agreement.tpaId ?? policy.tpaId, policyNumber: policy.policyNumber, invoiceAmount: invoice.total }
  }

  private async assertPractitioner(orgId: string, practitionerId: string | null) {
    if (practitionerId && !(await this.prisma.practitioner.count({ where: { id: practitionerId, orgId } }))) throw unprocessable('PRACTITIONER_UNKNOWN', 'Choose a doctor or therapist of this clinic.')
  }

  // Applies a change only to the version and status it was decided on.
  private async write(tx: Tx, access: AccessContext, id: string, version: number, status: ClaimStatus, data: Prisma.InsuranceClaimUncheckedUpdateManyInput) {
    const { count } = await tx.insuranceClaim.updateMany({ where: { id, orgId: access.orgId, version, status }, data: { ...data, version: { increment: 1 } } })
    if (count === 0) throw conflict('CLAIM_CHANGED', 'Someone else changed this claim. Reload it and try again.')
  }

  // ─── Scope and views ───────────────────────────────────────────────────────

  // Claims at the member's branches; a therapist only sees those of the patients booked with them.
  private async scope(access: AccessContext): Promise<Prisma.InsuranceClaimWhereInput> {
    const { patients, branches } = await this.careScope.resolve(access)
    return { orgId: access.orgId, ...(branches === 'all' ? {} : { branchId: { in: [...branches] } }), ...(patients === 'all' ? {} : { patient: { appointments: { some: { practitionerId: patients.practitionerId } } } }) }
  }

  private async invoiceScope(access: AccessContext): Promise<Prisma.InvoiceWhereInput> {
    const { patients, branches } = await this.careScope.resolve(access)
    return { orgId: access.orgId, ...(branches === 'all' ? {} : { branchId: { in: [...branches] } }), ...(patients === 'all' ? {} : { patient: { appointments: { some: { practitionerId: patients.practitionerId } } } }) }
  }

  private async where(access: AccessContext, query: ClaimFilter & { query?: string; status?: ClaimStatus | 'under_review' }): Promise<Prisma.InsuranceClaimWhereInput> {
    const contains = { contains: query.query, mode: 'insensitive' as const }
    return {
      AND: [
        await this.scope(access),
        {
          ...(query.insurerId ? { insurerId: query.insurerId } : {}),
          ...(query.tpaId ? { tpaId: query.tpaId } : {}),
          ...(query.branchId ? { branchId: query.branchId } : {}),
          ...(query.patientId ? { patientId: query.patientId } : {}),
          ...(query.status ? { status: query.status === 'under_review' ? { in: ['submitted', 'query'] } : query.status } : {}),
          createdAt: {
            ...(query.from ? { gte: zonedInstant(query.from, 0, this.env.CLINIC_TIMEZONE) } : {}),
            ...(query.to ? { lt: zonedInstant(query.to, 24 * 60, this.env.CLINIC_TIMEZONE) } : {}),
          },
        },
        query.query
          ? { OR: [{ reference: contains }, { insurerReference: contains }, { tpaReference: contains }, { invoice: { reference: contains } }, { patient: { fullName: contains } }, { patient: { mrn: contains } }] }
          : {},
      ],
    }
  }

  private async find(access: AccessContext, id: string) {
    const row = await this.prisma.insuranceClaim.findFirst({ where: { AND: [await this.scope(access), { id }] }, select: detailSelect })
    if (!row) throw notFound('Claim not found.')
    return row
  }

  private async invoice(access: AccessContext, id: string, db: Db = this.prisma) {
    const row = await db.invoice.findFirst({ where: { AND: [await this.invoiceScope(access), { id }] }, select: invoiceSelect })
    if (!row) throw notFound('Invoice not found.')
    return row
  }

  private today() {
    return localDate(new Date(), this.env.CLINIC_TIMEZONE)
  }

  private invoiceFacts(invoice: InvoiceRow): InvoiceFacts {
    return {
      branchId: invoice.branchId,
      date: isoDay(invoice.invoiceDate),
      balance: toPaise(invoice.total) - invoice.allocations.reduce((sum, entry) => sum + toPaise(entry.amount), 0),
      // A line's note is the service category at the time it was billed.
      lines: invoice.lines.map((line) => ({ category: line.note || (line.service?.category ?? ''), total: toPaise(line.total) })),
    }
  }

  private policyFacts(policy: { insurerId: string; tpaId: string | null; startDate: Date; expiryDate: Date; cashless: boolean; reimbursement: boolean; archivedAt: Date | null }): PolicyFacts {
    return { insurerId: policy.insurerId, tpaId: policy.tpaId, startDate: isoDay(policy.startDate), expiryDate: isoDay(policy.expiryDate), cashless: policy.cashless, reimbursement: policy.reimbursement, archived: policy.archivedAt !== null }
  }

  private agreementFacts(agreement: { insurerId: string; tpaId: string | null; status: string; startDate: Date; endDate: Date; coverage: string[]; methods: string[]; branches: Array<{ branchId: string }> }): AgreementFacts {
    return {
      insurerId: agreement.insurerId, tpaId: agreement.tpaId, status: agreement.status, startDate: isoDay(agreement.startDate), endDate: isoDay(agreement.endDate),
      coverage: agreement.coverage, methods: agreement.methods, branchIds: agreement.branches.map((entry) => entry.branchId),
    }
  }

  private invoiceView(invoice: InvoiceRow) {
    return {
      id: invoice.id, reference: invoice.reference, date: isoDay(invoice.invoiceDate), title: invoice.title, payer: invoice.payer, total: Number(invoice.total), balance: rupees(this.invoiceFacts(invoice).balance),
      patient: invoice.patient, branch: invoice.branch, encounter: invoice.encounter?.reference ?? null,
      lines: invoice.lines.map((line) => ({ name: line.name, category: line.note, total: Number(line.total) })),
    }
  }

  private row(row: ClaimRow) {
    const { invoice, ...rest } = row
    return {
      ...rest,
      invoiceAmount: Number(row.invoiceAmount), requestedAmount: Number(row.requestedAmount), approvedAmount: money(row.approvedAmount), patientResponsibility: money(row.patientResponsibility), settledAmount: money(row.settledAmount),
      submittedOn: dayOrNull(row.submittedOn), decidedOn: dayOrNull(row.decidedOn), settledOn: dayOrNull(row.settledOn),
      invoice: { id: invoice.id, reference: invoice.reference, date: isoDay(invoice.invoiceDate) },
    }
  }

  private detail(access: AccessContext, row: ClaimDetail) {
    const { policy, agreement } = row
    return {
      ...row,
      ...this.row(row),
      patient: row.patient,
      policyNumber: seesFullNumber(access) ? row.policyNumber : maskNumber(row.policyNumber),
      policy: { ...policy, startDate: isoDay(policy.startDate), expiryDate: isoDay(policy.expiryDate), sumInsured: Number(policy.sumInsured), documents: policy.documents.map(documentView) },
      agreement: { ...agreement, startDate: isoDay(agreement.startDate), endDate: isoDay(agreement.endDate), status: agreement.status === 'active' && isoDay(agreement.endDate) < this.today() ? ('expired' as const) : agreement.status },
      createdBy: row.createdBy.fullName,
      updatedBy: row.updatedBy?.fullName ?? null,
      documents: row.documents.map(documentView),
      // No person is named when the insurer's answer through NHCX made the change.
      history: row.history.map(({ changedBy, ...entry }) => ({ ...entry, changedBy: changedBy?.fullName ?? 'Insurer (NHCX)' })),
      nhcxPreauthAmount: money(row.nhcxPreauthAmount),
      // A claim sent through NHCX moves on the insurer's answers; staff only record the settlement.
      nextStatuses: row.nhcxClaim && row.nhcxClaim !== 'failed' ? nextStatuses(row.status).filter((to) => to === 'settled') : nextStatuses(row.status),
    }
  }

  private totals(groups: Array<{ status: ClaimStatus; method: string; _count: { _all: number }; _sum: { requestedAmount: Prisma.Decimal | null; approvedAmount: Prisma.Decimal | null; settledAmount: Prisma.Decimal | null } }>) {
    const { counts, amounts } = claimTotals(
      groups.map((group) => ({ status: group.status, method: group.method, count: group._count._all, requested: toPaise(group._sum.requestedAmount ?? 0), approved: toPaise(group._sum.approvedAmount ?? 0), settled: toPaise(group._sum.settledAmount ?? 0) })),
    )
    return { counts, amounts: Object.fromEntries(Object.entries(amounts).map(([key, paise]) => [key, rupees(paise)])) as typeof amounts }
  }

  private record(access: AccessContext, actorUserId: string, action: string, id: string, details: Prisma.InputJsonObject, client: ClientInfo, tx: Tx) {
    return this.audit.record({ action, entityType: 'insurance_claim', entityId: id, orgId: access.orgId, actorUserId, details }, client, tx)
  }
}
