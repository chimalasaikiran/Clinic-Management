import { Inject, Injectable } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, notFound, unprocessable } from '../../common/errors/app-error'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { ENV, Env } from '../../config/env'
import { PrismaService } from '../../database/prisma.service'
import type { ClaimStatus, NhcxStepStatus, Prisma } from '../../generated/prisma/client'
import { canMove } from '../insurance/claims.logic'
import { ClaimsService } from '../insurance/claims.service'
import { CareScopeService } from '../scheduling/care-scope.service'
import { localDate } from '../scheduling/clinic-time'
import { claimBundle, ClaimAnswer, eligibilityBundle, PatientFacts, PolicyFacts, readClaimAnswer, readEligibility, WORKFLOW } from './claim-bundles'
import { FailedMessage, NhcxMessagesService, ReceivedMessage } from './messages.service'
import { clip, NhcxError } from './nhcx.logic'

// Steps that are with the insurer: nothing is sent again until it answers or the message fails.
const OPEN: readonly NhcxStepStatus[] = ['sent', 'acknowledged', 'query']
const VIA_NHCX = 'Insurer’s answer through NHCX'

const policyFacts = { policyNumber: true, memberId: true, holderName: true, relationship: true, startDate: true, expiryDate: true } as const
const payers = { insurer: { select: { name: true, nhcxCode: true } }, tpa: { select: { name: true, nhcxCode: true } } } as const
const patientFacts = { id: true, mrn: true, fullName: true, gender: true, dateOfBirth: true, mobile: true, homeBranchId: true } as const

// Eligibility, pre-authorisation and claims through NHCX, on the clinic's existing policies and claims. A claim's
// status changes only when the insurer answers: sending it marks it "sent", nothing more. Settlement is recorded by
// hand (phase E3 adds the payment notice).
@Injectable()
export class NhcxClaimsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly messages: NhcxMessagesService,
    private readonly claims: ClaimsService,
    private readonly careScope: CareScopeService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {
    messages.register('coverageeligibility/on_check', (message) => this.onEligibility(message))
    messages.register('preauth/on_submit', (message) => this.onPreauth(message))
    messages.register('claim/on_submit', (message) => this.onClaim(message))
    messages.onFailure('coverageeligibility/check', (message) => this.eligibilityFailed(message))
    messages.onFailure('preauth/submit', (message) => this.stepFailed(message, 'nhcxPreauth'))
    messages.onFailure('claim/submit', (message) => this.stepFailed(message, 'nhcxClaim'))
  }

  // ─── Sending ────────────────────────────────────────────────────────────────

  // Asks the insurer whether a policy is in force and what is left on it. Sent from the patient's home branch unless
  // another is named.
  async checkEligibility(access: AccessContext, policyId: string, branchId: string | null, actorUserId: string, client: ClientInfo) {
    const policy = await this.prisma.patientInsurancePolicy.findFirst({
      where: { id: policyId, orgId: access.orgId, archivedAt: null, patient: await this.patientScope(access) },
      select: { id: true, nhcxEligibility: true, ...policyFacts, ...payers, patient: { select: patientFacts } },
    })
    if (!policy) throw notFound('Policy not found.')
    if (policy.nhcxEligibility === 'sent') throw conflict('NHCX_WAITING', 'An eligibility check for this policy is already waiting for the insurer.')
    const branch = branchId ?? policy.patient.homeBranchId
    const sender = await this.branch(access, branch)
    const payer = this.payer(policy)
    const patient = await this.patient(access.orgId, policy.patient)
    const payload = eligibilityBundle({ patient, policy: this.policy(policy), provider: sender, payer })
    await this.prisma.transaction(async (tx) => {
      await this.messages.enqueue({ orgId: access.orgId, branchId: branch, action: 'coverageeligibility/check', recipientCode: payer.code, status: 'request.initiated', abhaNumber: patient.abhaNumber, policyId: policy.id, payload, createdById: actorUserId }, tx)
      await tx.patientInsurancePolicy.update({ where: { id: policy.id }, data: { nhcxEligibility: 'sent', nhcxEligibilityNote: null } })
      await this.audit.record({ action: 'nhcx.eligibility.sent', entityType: 'insurance_policy', entityId: policy.id, orgId: access.orgId, actorUserId, details: { recipient: payer.code } }, client, tx)
    })
    return this.policyView(access, policy.id)
  }

  // Sends a draft cashless claim to the insurer for pre-authorisation.
  async preauth(access: AccessContext, claimId: string, actorUserId: string, client: ClientInfo) {
    const claim = await this.claims.assertSendable(access, claimId)
    if (claim.method !== 'cashless') throw unprocessable('CASHLESS_ONLY', 'Pre-authorisation is for cashless claims.')
    if (claim.nhcxPreauth && (OPEN.includes(claim.nhcxPreauth) || claim.nhcxPreauth === 'approved')) throw conflict('NHCX_WAITING', 'This claim’s pre-authorisation is already with the insurer or approved.')
    if (claim.nhcxClaim && claim.nhcxClaim !== 'failed') throw conflict('NHCX_CLAIM', 'This claim has already been sent through NHCX.')
    await this.send(access, claimId, 'preauthorization', actorUserId, client)
    return this.claimView(access, claimId)
  }

  // Sends a draft cashless claim. It stays a draft, marked "sent", until the insurer acknowledges it.
  async submit(access: AccessContext, claimId: string, actorUserId: string, client: ClientInfo) {
    const claim = await this.claims.assertSendable(access, claimId)
    if (claim.method !== 'cashless') throw unprocessable('CASHLESS_ONLY', 'Only cashless claims go to the insurer from the clinic; a reimbursement is claimed by the patient.')
    if (claim.nhcxClaim && claim.nhcxClaim !== 'failed') throw conflict('NHCX_CLAIM', 'This claim has already been sent through NHCX.')
    if (claim.nhcxPreauth && OPEN.includes(claim.nhcxPreauth)) throw conflict('NHCX_WAITING', 'Wait for the insurer to answer the pre-authorisation first.')
    await this.send(access, claimId, 'claim', actorUserId, client)
    return this.claimView(access, claimId)
  }

  private async send(access: AccessContext, claimId: string, use: 'preauthorization' | 'claim', actorUserId: string, client: ClientInfo) {
    const claim = await this.prisma.insuranceClaim.findFirstOrThrow({
      where: { id: claimId, orgId: access.orgId },
      select: {
        id: true, reference: true, branchId: true, treatment: true, requestedAmount: true, createdAt: true, nhcxPreauth: true, nhcxPreauthRef: true, version: true,
        ...payers,
        patient: { select: patientFacts },
        policy: { select: policyFacts },
        invoice: { select: { invoiceDate: true, lines: { select: { code: true, name: true, quantity: true, unitPrice: true, total: true }, orderBy: { position: 'asc' } } } },
        practitioner: { select: { displayName: true, membershipId: true } },
        documents: { select: { kind: true, fileName: true, mimeType: true, data: true }, orderBy: { createdAt: 'asc' } },
      },
    })
    const sender = await this.branch(access, claim.branchId)
    const payer = this.payer(claim)
    const patient = await this.patient(access.orgId, claim.patient)
    const registration = claim.practitioner
      ? (await this.prisma.staffMember.findFirst({ where: { orgId: access.orgId, membershipId: claim.practitioner.membershipId }, select: { councilNumber: true } }))?.councilNumber?.trim() || null
      : null
    const payload = claimBundle({
      claim: {
        use,
        reference: claim.reference,
        createdAt: claim.createdAt,
        invoiceDate: claim.invoice.invoiceDate,
        treatment: claim.treatment,
        requestedAmount: Number(claim.requestedAmount),
        preAuthRef: use === 'claim' && claim.nhcxPreauth === 'approved' ? claim.nhcxPreauthRef : null,
        practitioner: claim.practitioner ? { name: claim.practitioner.displayName, registration } : null,
        lines: claim.invoice.lines.map((line) => ({ code: line.code, name: line.name, quantity: line.quantity, unitPrice: Number(line.unitPrice), total: Number(line.total) })),
        documents: claim.documents.map((document) => ({ ...document, data: Buffer.from(document.data) })),
      },
      patient,
      policy: this.policy(claim),
      provider: sender,
      payer,
    })
    const preauth = use === 'preauthorization'
    await this.prisma.transaction(async (tx) => {
      const { count } = await tx.insuranceClaim.updateMany({
        where: { id: claim.id, version: claim.version, status: 'draft' },
        data: preauth
          ? { nhcxPreauth: 'sent', nhcxPreauthAmount: null, nhcxPreauthRef: null, nhcxPreauthNote: null, version: { increment: 1 }, updatedById: actorUserId }
          : { nhcxClaim: 'sent', nhcxClaimNote: null, version: { increment: 1 }, updatedById: actorUserId },
      })
      if (!count) throw conflict('CLAIM_CHANGED', 'Someone else changed this claim. Reload it and try again.')
      await this.messages.enqueue({
        orgId: access.orgId,
        branchId: claim.branchId,
        action: preauth ? 'preauth/submit' : 'claim/submit',
        recipientCode: payer.code,
        status: 'request.initiated',
        workflowId: preauth ? WORKFLOW.preauth : WORKFLOW.claim,
        abhaNumber: patient.abhaNumber,
        claimId: claim.id,
        payload,
        createdById: actorUserId,
      }, tx)
      await this.audit.record({ action: preauth ? 'nhcx.preauth.sent' : 'nhcx.claim.sent', entityType: 'insurance_claim', entityId: claim.id, orgId: access.orgId, actorUserId, details: { reference: claim.reference, recipient: payer.code } }, client, tx)
    })
  }

  // ─── The insurer's answers ──────────────────────────────────────────────────

  private async onEligibility(message: ReceivedMessage) {
    const policyId = message.answers?.policyId
    if (!policyId) return
    const answer = readEligibility(message.payload)
    if (!answer) throw new NhcxError('rejected', 'NO_ELIGIBILITY_RESPONSE', 'The insurer’s answer has no CoverageEligibilityResponse.')
    await this.prisma.patientInsurancePolicy.update({
      where: { id: policyId },
      data: { nhcxEligibility: answer.outcome === 'error' ? 'failed' : 'answered', nhcxInforce: answer.inforce, nhcxBalance: answer.balance, nhcxEligibilityNote: answer.note, nhcxCheckedAt: new Date() },
    })
  }

  private async onPreauth(message: ReceivedMessage) {
    const claimId = message.answers?.claimId
    if (!claimId) return
    const answer = readClaimAnswer(message.payload, stringOrNull(message.header['x-hcx-workflow_id']))
    const claim = await this.prisma.insuranceClaim.findUniqueOrThrow({ where: { id: claimId }, select: { id: true, orgId: true, reference: true, requestedAmount: true, nhcxPreauth: true } })
    // A late acknowledgement does not undo a decision already received.
    if (answer.decision === 'acknowledged' && claim.nhcxPreauth !== 'sent') return
    if (answer.decision === 'approved' && answer.approved! > Number(claim.requestedAmount)) throw new NhcxError('rejected', 'APPROVED_TOO_HIGH', 'The insurer approved more than was requested; the answer is kept for staff to check.')
    await this.prisma.insuranceClaim.update({
      where: { id: claim.id },
      data: {
        nhcxPreauth: answer.decision,
        nhcxPreauthNote: answer.note,
        ...(answer.decision === 'approved' ? { nhcxPreauthAmount: answer.approved, nhcxPreauthRef: answer.preAuthRef } : {}),
        ...(answer.preAuthRef ? { nhcxPreauthRef: answer.preAuthRef } : {}),
        version: { increment: 1 },
      },
    })
    await this.audit.record({ action: `nhcx.preauth.${answer.decision}`, entityType: 'insurance_claim', entityId: claim.id, orgId: claim.orgId, actorUserId: null, details: { reference: claim.reference, approved: answer.approved } }, null)
  }

  // The claim follows the insurer: acknowledged → submitted, then approved, queried or rejected.
  private async onClaim(message: ReceivedMessage) {
    const claimId = message.answers?.claimId
    if (!claimId) return
    const answer = readClaimAnswer(message.payload, stringOrNull(message.header['x-hcx-workflow_id']))
    await this.prisma.transaction(async (tx) => {
      await tx.$queryRaw`select id from insurance_claims where id = ${claimId}::uuid for update`
      const claim = await tx.insuranceClaim.findUniqueOrThrow({
        where: { id: claimId },
        select: { id: true, orgId: true, reference: true, status: true, requestedAmount: true, insurerReference: true, tpaReference: true, submittedOn: true, nhcxClaim: true },
      })
      const steps = this.steps(claim.status, answer.decision)
      if (steps === null) {
        // A late acknowledgement after a decision changes nothing; any other answer out of order is kept for staff.
        if (answer.decision === 'acknowledged') return
        throw new NhcxError('rejected', 'CLAIM_ALREADY_DECIDED', `The insurer answered "${answer.decision}" for a claim that is already ${claim.status}.`)
      }
      if (answer.decision === 'approved' && answer.approved! > Number(claim.requestedAmount)) throw new NhcxError('rejected', 'APPROVED_TOO_HIGH', 'The insurer approved more than was requested; the answer is kept for staff to check.')
      const today = new Date(`${localDate(new Date(), this.env.CLINIC_TIMEZONE)}T00:00:00Z`)
      let from = claim.status
      for (const to of steps) {
        await tx.insuranceClaim.update({ where: { id: claim.id }, data: { ...this.change(to, answer, claim, today, message.header['x-hcx-correlation_id']), status: to, version: { increment: 1 } } })
        await tx.insuranceClaimStatusHistory.create({ data: { claimId: claim.id, fromStatus: from, toStatus: to, remarks: clip(answer.note && to !== 'submitted' ? `${VIA_NHCX}: ${answer.note}` : VIA_NHCX, 1000), changedById: null } })
        await this.audit.record({ action: `insurance.claim_${to}`, entityType: 'insurance_claim', entityId: claim.id, orgId: claim.orgId, actorUserId: null, details: { reference: claim.reference, from, via: 'nhcx' } }, null, tx)
        from = to
      }
      await tx.insuranceClaim.update({ where: { id: claim.id }, data: { nhcxClaim: answer.decision, nhcxClaimNote: answer.note } })
    })
  }

  // The status changes an answer makes, from where the claim stands; null when it does not fit.
  private steps(status: ClaimStatus, decision: ClaimAnswer['decision']): ClaimStatus[] | null {
    const target: ClaimStatus = decision === 'acknowledged' ? 'submitted' : decision === 'query' ? 'query' : decision
    if (status === target) return decision === 'acknowledged' ? [] : null
    // An insurer may decide without acknowledging first: the claim was submitted all the same.
    const path: ClaimStatus[] = status === 'draft' && target !== 'submitted' ? ['submitted', target] : [target]
    let at = status
    for (const step of path) {
      if (!canMove(at, step)) return null
      at = step
    }
    return path
  }

  private change(to: ClaimStatus, answer: ClaimAnswer, claim: { insurerReference: string | null; tpaReference: string | null; submittedOn: Date | null }, today: Date, correlationId: string): Prisma.InsuranceClaimUncheckedUpdateInput {
    switch (to) {
      case 'submitted':
        // The insurer's reference when it gives one; otherwise the NHCX thread, which identifies the claim there.
        return { insurerReference: answer.insurerReference ?? claim.insurerReference ?? (claim.tpaReference ? undefined : clip(correlationId, 80)), submittedOn: claim.submittedOn ?? today }
      case 'approved':
        return { approvedAmount: answer.approved, decidedOn: today }
      case 'query':
        return { queryDetails: answer.note ?? 'The insurer asked for more information.' }
      case 'rejected':
        return { rejectionReason: answer.note ?? 'Rejected by the insurer.', decidedOn: today }
      default:
        return {}
    }
  }

  private async eligibilityFailed(message: FailedMessage) {
    if (!message.policyId) return
    await this.prisma.patientInsurancePolicy.updateMany({ where: { id: message.policyId, nhcxEligibility: 'sent' }, data: { nhcxEligibility: 'failed', nhcxEligibilityNote: clip(message.errorMessage ?? 'The check could not be sent.', 1000) } })
  }

  private async stepFailed(message: FailedMessage, field: 'nhcxPreauth' | 'nhcxClaim') {
    if (!message.claimId) return
    const note = clip(`${message.errorCode ?? 'NHCX'}: ${message.errorMessage ?? 'The message could not be delivered.'}`, 1000)
    await this.prisma.insuranceClaim.updateMany({
      where: { id: message.claimId, [field]: { in: ['sent', 'acknowledged'] } },
      data: field === 'nhcxPreauth' ? { nhcxPreauth: 'failed', nhcxPreauthNote: note } : { nhcxClaim: 'failed', nhcxClaimNote: note },
    })
  }

  // ─── For people ─────────────────────────────────────────────────────────────

  async claimView(access: AccessContext, claimId: string) {
    const claim = await this.prisma.insuranceClaim.findFirst({
      where: { AND: [await this.claimScope(access), { id: claimId }] },
      select: { id: true, reference: true, status: true, method: true, nhcxPreauth: true, nhcxPreauthAmount: true, nhcxPreauthRef: true, nhcxPreauthNote: true, nhcxClaim: true, nhcxClaimNote: true, insurer: { select: { nhcxCode: true } }, tpa: { select: { nhcxCode: true } } },
    })
    if (!claim) throw notFound('Claim not found.')
    const { insurer, tpa, nhcxPreauthAmount, ...rest } = claim
    return {
      ...rest,
      nhcxPreauthAmount: nhcxPreauthAmount === null ? null : Number(nhcxPreauthAmount),
      recipientCode: tpa?.nhcxCode ?? insurer.nhcxCode ?? null,
      messages: await this.messages.list(access, { claimId, limit: 50 }),
    }
  }

  async policyView(access: AccessContext, policyId: string) {
    const policy = await this.prisma.patientInsurancePolicy.findFirst({
      where: { id: policyId, orgId: access.orgId, patient: await this.patientScope(access) },
      select: { id: true, nhcxEligibility: true, nhcxInforce: true, nhcxBalance: true, nhcxEligibilityNote: true, nhcxCheckedAt: true, insurer: { select: { nhcxCode: true } }, tpa: { select: { nhcxCode: true } } },
    })
    if (!policy) throw notFound('Policy not found.')
    const { insurer, tpa, nhcxBalance, ...rest } = policy
    return { ...rest, nhcxBalance: nhcxBalance === null ? null : Number(nhcxBalance), recipientCode: tpa?.nhcxCode ?? insurer.nhcxCode ?? null }
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────

  private async patientScope(access: AccessContext): Promise<Prisma.PatientWhereInput> {
    const { patients } = await this.careScope.resolve(access)
    return patients === 'all' ? {} : { appointments: { some: { practitionerId: patients.practitionerId } } }
  }

  private async claimScope(access: AccessContext): Promise<Prisma.InsuranceClaimWhereInput> {
    const { patients, branches } = await this.careScope.resolve(access)
    return { orgId: access.orgId, ...(branches === 'all' ? {} : { branchId: { in: [...branches] } }), ...(patients === 'all' ? {} : { patient: { appointments: { some: { practitionerId: patients.practitionerId } } } }) }
  }

  // The sending branch, as NHCX knows it: its HFR ID and name, with a participant code (checked when queued).
  private async branch(access: AccessContext, branchId: string) {
    if (access.branchScope !== 'all' && !access.branchScope.includes(branchId)) throw notFound('Branch not found.')
    const branch = await this.prisma.branch.findFirst({ where: { id: branchId, orgId: access.orgId }, select: { name: true, abdmFacility: { select: { facilityId: true } } } })
    if (!branch) throw notFound('Branch not found.')
    if (!branch.abdmFacility) throw unprocessable('FACILITY_REQUIRED', 'This branch has no HFR ID, so it cannot send through NHCX.')
    return { code: branch.abdmFacility.facilityId, name: branch.name }
  }

  // Claims go to the TPA when it is on NHCX, otherwise to the insurer.
  private payer(row: { insurer: { name: string; nhcxCode: string | null }; tpa: { name: string; nhcxCode: string | null } | null }) {
    if (row.tpa?.nhcxCode) return { code: row.tpa.nhcxCode, name: row.tpa.name }
    if (row.insurer.nhcxCode) return { code: row.insurer.nhcxCode, name: row.insurer.name }
    throw unprocessable('PAYER_NOT_ON_NHCX', 'Neither the insurer nor the TPA has an NHCX participant code. Add it under ABDM & NHCX, or keep this claim manual.')
  }

  private async patient(orgId: string, patient: { id: string; mrn: string; fullName: string; gender: string; dateOfBirth: Date; mobile: string }): Promise<PatientFacts> {
    const abha = await this.prisma.patientAbhaLink.findFirst({ where: { orgId, patientId: patient.id, unlinkedAt: null }, select: { abhaNumber: true } })
    return { mrn: patient.mrn, fullName: patient.fullName, gender: patient.gender, dateOfBirth: patient.dateOfBirth, mobile: patient.mobile, abhaNumber: abha?.abhaNumber ?? null }
  }

  private policy(row: { policy?: PolicyFacts } & Partial<PolicyFacts>): PolicyFacts {
    const source = row.policy ?? (row as PolicyFacts)
    return { policyNumber: source.policyNumber, memberId: source.memberId, holderName: source.holderName, relationship: source.relationship, startDate: source.startDate, expiryDate: source.expiryDate }
  }
}

const stringOrNull = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null)

