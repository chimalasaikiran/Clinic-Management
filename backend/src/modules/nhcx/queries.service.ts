import { Inject, Injectable } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, notFound, unprocessable } from '../../common/errors/app-error'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { ENV, Env } from '../../config/env'
import { PrismaService, Tx } from '../../database/prisma.service'
import { isUniqueViolation } from '../../database/prisma-errors'
import type { Prisma } from '../../generated/prisma/client'
import { toPaise } from '../billing/money'
import { AbdmGateway } from '../abdm/gateway.client'
import { openJson, sealJson } from '../abdm/sealed'
import { CareScopeService } from '../scheduling/care-scope.service'
import { localDate } from '../scheduling/clinic-time'
import { FailedMessage, NhcxMessagesService, ReceivedMessage } from './messages.service'
import { clip, NhcxError } from './nhcx.logic'
import { claimNumbers, communicationReply, PAYMENT_STAGE, paymentAcknowledgement, readPayment, readQuestion } from './query-bundles'

const VIA_NHCX = 'Insurer’s answer through NHCX'
const inr = (rupees: number) => `₹${rupees.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`

const COMMUNICATION_SELECT = {
  id: true, branchId: true, claimId: true, senderCode: true, workflowId: true, question: true, status: true, reply: true, replyDocumentIds: true,
  repliedAt: true, errorMessage: true, createdAt: true, claim: { select: { reference: true, status: true } },
} as const
const NOTICE_SELECT = {
  id: true, branchId: true, claimId: true, senderCode: true, workflowId: true, stage: true, claimNumber: true, noticeAmount: true, paymentAmount: true,
  paymentDate: true, utr: true, deductions: true, outcome: true, note: true, createdAt: true, claim: { select: { reference: true, status: true } },
} as const

// What insurers send on their own initiative through NHCX: questions about a claim (answered by staff with text and
// the claim's documents) and payment notices (acknowledged at once; a settlement is recorded on the claim, and no
// billing payment is posted).
@Injectable()
export class NhcxQueriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
    private readonly messages: NhcxMessagesService,
    private readonly careScope: CareScopeService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {
    messages.register('communication/request', (message) => this.onQuestion(message))
    messages.register('paymentnotice/request', (message) => this.onPayment(message))
    messages.onFailure('communication/on_request', (message) => this.replyFailed(message))
  }

  private secret() {
    const key = this.gateway.settings.key
    if (!key) throw new NhcxError('rejected', 'ABDM_NOT_CONFIGURED', 'ABDM_SECRET_KEY is not set on this server.')
    return key
  }

  // The clinic's claim an insurer's message is about: named in the bundle by the clinic's reference, the insurer's
  // reference or the pre-auth reference, and only among claims the clinic sent to that same insurer through NHCX.
  private async findClaim(db: Tx | PrismaService, orgId: string, sender: string, payload: unknown) {
    const numbers = claimNumbers(payload)
    if (!numbers.length) return null
    return db.insuranceClaim.findFirst({
      where: {
        orgId,
        OR: [{ reference: { in: numbers } }, { insurerReference: { in: numbers } }, { nhcxPreauthRef: { in: numbers } }],
        nhcxMessages: { some: { direction: 'outgoing', action: { in: ['preauth/submit', 'claim/submit'] }, recipientCode: sender } },
      },
      select: { id: true, reference: true, status: true, insurerReference: true, approvedAmount: true, decidedOn: true, nhcxPreauth: true, nhcxClaim: true, version: true },
    })
  }

  // ─── Questions ──────────────────────────────────────────────────────────────

  private async onQuestion(message: ReceivedMessage) {
    const question = readQuestion(message.payload)
    if (!question) throw new NhcxError('rejected', 'NO_COMMUNICATION_REQUEST', 'The insurer’s message has no CommunicationRequest.')
    const sender = message.header['x-hcx-sender_code']
    await this.prisma.transaction(async (tx) => {
      const claim = await this.findClaim(tx, message.orgId, sender, message.payload)
      try {
        await tx.nhcxCommunication.create({
          data: {
            orgId: message.orgId,
            branchId: message.branchId,
            claimId: claim?.id ?? null,
            messageId: message.id,
            senderCode: sender,
            correlationId: message.header['x-hcx-correlation_id'],
            workflowId: typeof message.header['x-hcx-workflow_id'] === 'string' ? clip(message.header['x-hcx-workflow_id'], 40) : null,
            question,
            request: sealJson(this.secret(), message.payload),
          },
        })
      } catch (error) {
        if (isUniqueViolation(error)) return
        throw error
      }
      if (!claim) return
      await tx.nhcxMessage.update({ where: { id: message.id }, data: { claimId: claim.id } })
      if (claim.status === 'submitted') {
        // The insurer queried a claim it is reviewing: the claim is now "query", as if staff had recorded it.
        await tx.insuranceClaim.update({ where: { id: claim.id }, data: { status: 'query', queryDetails: clip(question, 1000), ...(claim.nhcxClaim === 'sent' || claim.nhcxClaim === 'acknowledged' ? { nhcxClaim: 'query' } : {}), version: { increment: 1 } } })
        await tx.insuranceClaimStatusHistory.create({ data: { claimId: claim.id, fromStatus: 'submitted', toStatus: 'query', remarks: clip(`${VIA_NHCX}: ${question}`, 1000), changedById: null } })
        await this.audit.record({ action: 'insurance.claim_query', entityType: 'insurance_claim', entityId: claim.id, orgId: message.orgId, actorUserId: null, details: { reference: claim.reference, from: 'submitted', via: 'nhcx' } }, null, tx)
      } else if (claim.status === 'draft' && (claim.nhcxPreauth === 'sent' || claim.nhcxPreauth === 'acknowledged')) {
        await tx.insuranceClaim.update({ where: { id: claim.id }, data: { nhcxPreauth: 'query', nhcxPreauthNote: clip(question, 1000), version: { increment: 1 } } })
      }
    })
  }

  // Staff answer a question with text and, optionally, documents already on the claim.
  async reply(access: AccessContext, id: string, input: { reply: string; documentIds: string[] }, actorUserId: string, client: ClientInfo) {
    const row = await this.prisma.nhcxCommunication.findFirst({
      where: { AND: [await this.scope(access), { id }] },
      select: { id: true, branchId: true, claimId: true, senderCode: true, correlationId: true, workflowId: true, request: true, status: true },
    })
    if (!row) throw notFound('Question not found.')
    if (row.status === 'sent') throw conflict('ALREADY_ANSWERED', 'This question has been answered.')
    if (input.documentIds.length && !row.claimId) throw unprocessable('NO_CLAIM', 'This question names no claim of the clinic, so no claim documents can go with the answer.')
    const documents = input.documentIds.length
      ? await this.prisma.insuranceClaimDocument.findMany({ where: { id: { in: input.documentIds }, claimId: row.claimId! }, select: { id: true, kind: true, fileName: true, mimeType: true, data: true } })
      : []
    if (documents.length !== new Set(input.documentIds).size) throw unprocessable('DOCUMENT_UNKNOWN', 'Choose documents of this claim.')
    let payload
    try {
      payload = communicationReply(openJson(this.secret(), row.request), input.reply, documents.map((document) => ({ ...document, data: Buffer.from(document.data) })))
    } catch (error) {
      if (error instanceof NhcxError) throw unprocessable(error.code, error.message)
      throw error
    }
    await this.prisma.transaction(async (tx) => {
      const { count } = await tx.nhcxCommunication.updateMany({ where: { id: row.id, status: row.status }, data: { status: 'sent', reply: input.reply, replyDocumentIds: documents.map((document) => document.id), repliedById: actorUserId, repliedAt: new Date(), errorMessage: null } })
      if (!count) throw conflict('ALREADY_ANSWERED', 'This question has been answered.')
      const sent = await this.messages.enqueue({
        orgId: access.orgId,
        branchId: row.branchId,
        action: 'communication/on_request',
        recipientCode: row.senderCode,
        status: 'response.complete',
        correlationId: row.correlationId,
        workflowId: row.workflowId,
        claimId: row.claimId,
        payload,
        createdById: actorUserId,
      }, tx)
      await tx.nhcxCommunication.update({ where: { id: row.id }, data: { replyMessageId: sent.id } })
      await this.audit.record({ action: 'nhcx.query.answered', entityType: 'nhcx_communication', entityId: row.id, orgId: access.orgId, actorUserId, details: { claimId: row.claimId, documents: documents.length } }, client, tx)
    })
    return this.communication(access, row.id)
  }

  private async replyFailed(message: FailedMessage) {
    await this.prisma.nhcxCommunication.updateMany({ where: { replyMessageId: message.id, status: 'sent' }, data: { status: 'failed', errorMessage: clip(`${message.errorCode ?? 'NHCX'}: ${message.errorMessage ?? 'The answer could not be delivered.'}`, 500) } })
  }

  // ─── Payment notices ────────────────────────────────────────────────────────

  private async onPayment(message: ReceivedMessage) {
    const facts = readPayment(message.payload)
    if (!facts) throw new NhcxError('rejected', 'NO_PAYMENT_NOTICE', 'The insurer’s message has no PaymentNotice or PaymentReconciliation.')
    const sender = message.header['x-hcx-sender_code']
    const workflowId = typeof message.header['x-hcx-workflow_id'] === 'string' ? clip(message.header['x-hcx-workflow_id'], 40) : null
    const stage = workflowId ? (PAYMENT_STAGE[workflowId] ?? null) : null
    const numbers = claimNumbers(message.payload)
    let noticeId: string | null = null
    let claimNumber: string | null = numbers[0] ?? null
    let claimId: string | null = null
    await this.prisma.transaction(async (tx) => {
      const claim = await this.findClaim(tx, message.orgId, sender, message.payload)
      if (claim) {
        await tx.$queryRaw`select id from insurance_claims where id = ${claim.id}::uuid for update`
        claimNumber = claim.insurerReference ?? claimNumber
        claimId = claim.id
      }
      const { outcome, note } = claim ? await this.settle(tx, message.orgId, claim, stage, facts) : { outcome: 'unmatched', note: 'No claim of the clinic sent to this insurer matches this notice.' }
      try {
        const created = await tx.nhcxPaymentNotice.create({
          data: {
            orgId: message.orgId, branchId: message.branchId, claimId: claim?.id ?? null, messageId: message.id, senderCode: sender,
            correlationId: message.header['x-hcx-correlation_id'], workflowId, stage, claimNumber,
            noticeAmount: facts.noticeAmount, paymentAmount: facts.paymentAmount, paymentDate: facts.paymentDate ? new Date(`${facts.paymentDate}T00:00:00Z`) : null,
            utr: facts.utr, deductions: facts.deductions, outcome, note,
          },
          select: { id: true },
        })
        noticeId = created.id
      } catch (error) {
        if (isUniqueViolation(error)) return
        throw error
      }
      if (claim) await tx.nhcxMessage.update({ where: { id: message.id }, data: { claimId: claim.id } })
    })
    if (!noticeId) return
    // Every notice is acknowledged: it confirms receipt, not agreement with the amount.
    const ack = await this.messages.enqueue({
      orgId: message.orgId,
      branchId: message.branchId,
      action: 'paymentnotice/on_request',
      recipientCode: sender,
      status: 'response.complete',
      correlationId: message.header['x-hcx-correlation_id'],
      workflowId,
      claimId,
      payload: paymentAcknowledgement(message.payload, claimNumber),
      createdById: null,
    })
    await this.prisma.nhcxPaymentNotice.update({ where: { id: noticeId }, data: { ackMessageId: ack.id } })
  }

  // A settled notice for an approved claim records the settlement, as staff would by hand: the amount received, the
  // day and the UTR. Anything that does not fit is kept on the notice for staff.
  private async settle(tx: Tx, orgId: string, claim: NonNullable<Awaited<ReturnType<NhcxQueriesService['findClaim']>>>, stage: string | null, facts: ReturnType<typeof readPayment> & object) {
    if (stage !== 'settled') return { outcome: 'recorded', note: null }
    if (claim.status === 'settled') return { outcome: 'recorded', note: 'The claim was already settled.' }
    if (claim.status !== 'approved' || claim.approvedAmount === null) return { outcome: 'not_settled', note: `The claim is ${claim.status}, not approved, so the settlement was not recorded on it.` }
    if (facts.paymentAmount === null || !facts.utr) return { outcome: 'not_settled', note: 'The notice gives no amount or UTR.' }
    const approved = Number(claim.approvedAmount)
    if (toPaise(facts.paymentAmount) > toPaise(approved)) return { outcome: 'not_settled', note: `The insurer paid ${inr(facts.paymentAmount)}, more than the ${inr(approved)} approved; staff should check it.` }
    const today = localDate(new Date(), this.env.CLINIC_TIMEZONE)
    const decided = claim.decidedOn ? claim.decidedOn.toISOString().slice(0, 10) : today
    const day = facts.paymentDate && facts.paymentDate >= decided && facts.paymentDate <= today ? facts.paymentDate : today
    const shortfall = approved - facts.paymentAmount
    const deductions = facts.deductions.map((item) => `${item.type} ${inr(item.amount)}`).join(', ')
    const remarks = clip(
      shortfall > 0
        ? `${VIA_NHCX}: ${inr(shortfall)} less than approved${deductions ? ` (deductions: ${deductions})` : ''}.`
        : VIA_NHCX,
      1000,
    )
    await tx.insuranceClaim.update({ where: { id: claim.id }, data: { status: 'settled', settledAmount: facts.paymentAmount, settledOn: new Date(`${day}T00:00:00Z`), settlementReference: facts.utr, version: { increment: 1 } } })
    await tx.insuranceClaimStatusHistory.create({ data: { claimId: claim.id, fromStatus: 'approved', toStatus: 'settled', remarks, changedById: null } })
    await this.audit.record({ action: 'insurance.claim_settled', entityType: 'insurance_claim', entityId: claim.id, orgId, actorUserId: null, details: { reference: claim.reference, from: 'approved', via: 'nhcx' } }, null, tx)
    return { outcome: 'settled', note: null }
  }

  // ─── For people ─────────────────────────────────────────────────────────────

  private async scope(access: AccessContext): Promise<Prisma.NhcxCommunicationWhereInput & Prisma.NhcxPaymentNoticeWhereInput> {
    const { patients, branches } = await this.careScope.resolve(access)
    return {
      orgId: access.orgId,
      ...(branches === 'all' ? {} : { branchId: { in: [...branches] } }),
      ...(patients === 'all' ? {} : { claim: { patient: { appointments: { some: { practitionerId: patients.practitionerId } } } } }),
    }
  }

  private async communication(access: AccessContext, id: string) {
    const row = await this.prisma.nhcxCommunication.findFirst({ where: { AND: [await this.scope(access), { id }] }, select: COMMUNICATION_SELECT })
    if (!row) throw notFound('Question not found.')
    return row
  }

  async communications(access: AccessContext, query: { claimId?: string; status?: 'open' | 'sent' | 'failed' }) {
    return this.prisma.nhcxCommunication.findMany({
      where: { AND: [await this.scope(access), { ...(query.claimId ? { claimId: query.claimId } : {}), ...(query.status ? { status: query.status } : {}) }] },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: COMMUNICATION_SELECT,
    })
  }

  async paymentNotices(access: AccessContext, query: { claimId?: string; outcome?: string }) {
    const rows = await this.prisma.nhcxPaymentNotice.findMany({
      where: { AND: [await this.scope(access), { ...(query.claimId ? { claimId: query.claimId } : {}), ...(query.outcome ? { outcome: query.outcome } : {}) }] },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: NOTICE_SELECT,
    })
    return rows.map((row) => ({
      ...row,
      noticeAmount: row.noticeAmount === null ? null : Number(row.noticeAmount),
      paymentAmount: row.paymentAmount === null ? null : Number(row.paymentAmount),
      paymentDate: row.paymentDate ? row.paymentDate.toISOString().slice(0, 10) : null,
    }))
  }
}
