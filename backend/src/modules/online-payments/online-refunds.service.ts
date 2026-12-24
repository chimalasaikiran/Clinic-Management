import { Inject, Injectable, Logger } from '@nestjs/common'
import { conflict, notFound, unprocessable } from '../../common/errors/app-error'
import { LiveEvent, LiveService } from '../../common/realtime/live.service'
import type { ClientInfo } from '../../common/utils/request'
import { PrismaService, Tx } from '../../database/prisma.service'
import { rupees, toPaise } from '../billing/money'
import { RefundsService } from '../billing/refunds.service'
import { ProviderError } from '../messaging/providers'
import { GatewayService } from './gateway.service'
import { refundCheckAt, refundStateOf } from './online-payments.logic'
import type { OnlineRefundInput } from './online-payments.schemas'
import { RAZORPAY, RazorpayClient, RazorpayRefund } from './razorpay.client'
import { PaymentSource, SettlementService } from './settlement.service'

const refundSelect = {
  id: true, orgId: true, onlinePaymentId: true, razorpayRefundId: true, amount: true, status: true, createdAt: true,
  refund: { select: { id: true, reference: true, paymentId: true, amount: true, releasesAllocations: true } },
} as const

const ourId = (refund: RazorpayRefund) => (refund.notes && !Array.isArray(refund.notes) ? refund.notes.online_refund_id : undefined)

// Refunds through Razorpay. Each one is also a refund in the billing ledger, so the two always agree. It counts as
// refunded only when Razorpay reports it processed.
@Injectable()
export class OnlineRefundsService {
  private readonly logger = new Logger('OnlineRefunds')

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: GatewayService,
    private readonly settlement: SettlementService,
    private readonly refunds: RefundsService,
    private readonly live: LiveService,
    @Inject(RAZORPAY) private readonly razorpay: RazorpayClient,
  ) {}

  async request(orgId: string, id: string, input: OnlineRefundInput, actorUserId: string, client: ClientInfo) {
    const found = await this.prisma.onlinePayment.findFirst({ where: { id, orgId }, select: { live: true } })
    if (!found) throw notFound('Transaction not found.')
    if (!(await this.gateway.credentials(orgId, found.live))) {
      throw unprocessable('GATEWAY_NOT_CONNECTED', `This was paid in ${found.live ? 'live' : 'test'} mode. Connect the Razorpay ${found.live ? 'live' : 'test'} keys to refund it.`)
    }
    const { refundId, events } = await this.prisma.transaction(async (tx) => {
      const row = await this.settlement.lock(tx, id)
      const paymentId = (await tx.onlinePayment.findUniqueOrThrow({ where: { id }, select: { paymentId: true } })).paymentId
      if (row.status !== 'paid' || !paymentId) throw conflict('NOT_REFUNDABLE', 'Only a successful payment can be refunded.')
      const taken = await this.sum(tx, id, ['requested', 'pending', 'processed'])
      if (taken !== toPaise(input.alreadyRefunded)) throw conflict('REFUNDS_CHANGED', 'Another refund was made on this payment. Check the refund history before trying again.')
      const amount = toPaise(input.amount)
      if (amount > toPaise(row.amount) - taken) throw unprocessable('REFUND_EXCEEDS_ELIGIBLE', `Only ₹${rupees(toPaise(row.amount) - taken).toLocaleString('en-IN')} of this payment is left to refund.`)
      const ledger = await this.refunds.create(
        tx, orgId, actorUserId,
        { paymentId, amount: input.amount, reason: input.reason, method: 'Original payment method', internalReference: row.reference, notes: input.notes, releasesAllocations: true, status: 'approved' },
        client,
      )
      const refund = await tx.onlineRefund.create({ data: { orgId, onlinePaymentId: id, refundId: ledger.id, amount: input.amount, requestedById: actorUserId, nextCheckAt: refundCheckAt(new Date(), new Date()) }, select: { id: true } })
      await this.settlement.event(tx, id, 'refund_requested', 'staff', `${ledger.reference} · ₹${input.amount.toLocaleString('en-IN')} · ${input.reason}`, actorUserId)
      return { refundId: refund.id, events: [this.settlement.changed(row)] }
    })
    await this.live.publish(events)
    // Recorded before it is sent: if this process stops now, the worker sends it.
    await this.send(refundId)
    return id
  }

  // Sends a refund, or finds out what became of one already sent. Safe to repeat.
  async send(id: string, now = new Date()) {
    const row = await this.prisma.onlineRefund.findUniqueOrThrow({ where: { id }, select: { ...refundSelect, onlinePayment: { select: { live: true, razorpayPaymentId: true, reference: true } } } })
    if (row.status === 'processed' || row.status === 'failed') return
    const later = () => this.prisma.onlineRefund.updateMany({ where: { id, status: { in: ['requested', 'pending'] } }, data: { nextCheckAt: refundCheckAt(row.createdAt, now) } })
    const paymentId = row.onlinePayment.razorpayPaymentId!
    const keys = await this.gateway.credentials(row.orgId, row.onlinePayment.live)
    if (!keys) return later()
    try {
      const sent = (await this.razorpay.paymentRefunds(keys, paymentId)).find((refund) => refund.id === row.razorpayRefundId || ourId(refund) === id)
      const refund =
        sent ??
        (await this.razorpay.createRefund(keys, paymentId, { amount: toPaise(row.amount), notes: { online_refund_id: id, refund: row.refund.reference, transaction: row.onlinePayment.reference } }, id.replaceAll('-', '')))
      await this.apply(row.orgId, refund, sent ? 'reconcile' : 'staff')
      if (refund.status === 'pending') await later()
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      // Refused outright, for example a balance too low to refund from: nothing was sent. Anything else is tried again.
      if (error.kind === 'rejected' && row.status === 'requested') return this.live.publish(await this.prisma.transaction((tx) => this.fail(tx, id, error.message, 'staff')))
      this.logger.warn({ code: error.code, onlineRefundId: id }, 'A refund could not be confirmed with Razorpay')
      await later()
    }
  }

  // Applies what Razorpay says about a refund, including one made in its own dashboard.
  async apply(orgId: string, remote: RazorpayRefund, source: PaymentSource) {
    const payment = await this.prisma.onlinePayment.findFirst({ where: { orgId, razorpayPaymentId: remote.payment_id }, select: { id: true } })
    // Not one of ours, or money Razorpay returned for a payment that never counted.
    if (!payment) return false
    const events = await this.prisma.transaction(async (tx) => {
      const locked = await this.settlement.lock(tx, payment.id)
      const known = ourId(remote)
      const row =
        (await tx.onlineRefund.findUnique({ where: { razorpayRefundId: remote.id }, select: refundSelect })) ??
        (known ? await tx.onlineRefund.findFirst({ where: { id: known, onlinePaymentId: payment.id }, select: refundSelect }) : null) ??
        (await this.adopt(tx, locked, remote))
      if (row.status === 'processed' || row.status === 'failed') return []
      if (remote.status === 'failed') return this.fail(tx, row.id, 'Razorpay could not return the money.', source, remote.id)
      if (remote.status === 'pending') {
        if (row.status === 'pending') return []
        await tx.onlineRefund.update({ where: { id: row.id }, data: { status: 'pending', razorpayRefundId: remote.id } })
        await this.settlement.event(tx, payment.id, 'refund_pending', source, `${row.refund.reference} · ${remote.id}`)
        return [this.settlement.changed(locked)]
      }
      await tx.onlineRefund.update({ where: { id: row.id }, data: { status: 'processed', razorpayRefundId: remote.id, completedAt: new Date(), nextCheckAt: null, errorMessage: null } })
      await this.refunds.complete(tx, orgId, null, row.refund, { outcomeReference: remote.id, note: 'Returned by Razorpay', alreadyReturned: true }, null)
      const refunded = await this.sum(tx, payment.id, ['processed'])
      await tx.onlinePayment.update({ where: { id: payment.id }, data: { refundedAmount: rupees(refunded), refundState: refundStateOf(refunded, toPaise(locked.amount)) } })
      await this.settlement.event(tx, payment.id, 'refund_processed', source, `${row.refund.reference} · ${remote.id}`)
      return [this.settlement.changed(locked), ...(await this.settlement.notice(tx, locked, 'refund_processed', rupees(remote.amount)))]
    })
    await this.live.publish(events)
    return true
  }

  // Everything Razorpay holds for a payment, for refunds whose webhook never arrived.
  async check(orgId: string, id: string, source: PaymentSource) {
    const row = await this.prisma.onlinePayment.findUniqueOrThrow({ where: { id }, select: { live: true, razorpayPaymentId: true } })
    const keys = await this.gateway.credentials(orgId, row.live)
    if (!keys || !row.razorpayPaymentId) return
    for (const refund of await this.razorpay.paymentRefunds(keys, row.razorpayPaymentId)) await this.apply(orgId, refund, source)
  }

  private async adopt(tx: Tx, payment: { id: string; orgId: string; reference: string }, remote: RazorpayRefund) {
    const { paymentId } = await tx.onlinePayment.findUniqueOrThrow({ where: { id: payment.id }, select: { paymentId: true } })
    const amount = rupees(remote.amount)
    const ledger = await this.refunds.create(
      tx, payment.orgId, null,
      {
        paymentId: paymentId!, amount, reason: 'Refunded in Razorpay', method: 'Original payment method', internalReference: payment.reference, notes: 'Made in the Razorpay dashboard',
        releasesAllocations: true, status: 'approved', alreadyReturned: true,
      },
      null,
    )
    return tx.onlineRefund.create({ data: { orgId: payment.orgId, onlinePaymentId: payment.id, refundId: ledger.id, amount, nextCheckAt: refundCheckAt(new Date(), new Date()) }, select: refundSelect })
  }

  private async fail(tx: Tx, id: string, message: string, source: PaymentSource, razorpayRefundId?: string): Promise<LiveEvent[]> {
    const { onlinePaymentId } = await tx.onlineRefund.findUniqueOrThrow({ where: { id }, select: { onlinePaymentId: true } })
    const payment = await this.settlement.lock(tx, onlinePaymentId)
    const row = await tx.onlineRefund.findUniqueOrThrow({ where: { id }, select: refundSelect })
    if (row.status === 'processed' || row.status === 'failed') return []
    await tx.onlineRefund.update({ where: { id }, data: { status: 'failed', errorMessage: message.slice(0, 300), completedAt: new Date(), nextCheckAt: null, ...(razorpayRefundId && { razorpayRefundId }) } })
    await this.refunds.notReturned(tx, row.orgId, row.refund, message)
    await this.settlement.event(tx, onlinePaymentId, 'refund_failed', source, `${row.refund.reference} · ${message}`)
    return [this.settlement.changed(payment), ...(await this.settlement.notice(tx, payment, 'refund_failed', Number(row.amount)))]
  }

  private async sum(tx: Tx, onlinePaymentId: string, statuses: Array<'requested' | 'pending' | 'processed'>) {
    const rows = await tx.onlineRefund.findMany({ where: { onlinePaymentId, status: { in: statuses } }, select: { amount: true } })
    return rows.reduce((total, row) => total + toPaise(row.amount), 0)
  }
}
