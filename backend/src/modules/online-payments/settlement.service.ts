import { Inject, Injectable, Logger } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import type { LiveEvent } from '../../common/realtime/live.service'
import { LiveService } from '../../common/realtime/live.service'
import { violatedConstraint } from '../../database/prisma-errors'
import { PrismaService, Tx } from '../../database/prisma.service'
import type { OnlinePaymentStatus } from '../../generated/prisma/client'
import { AppointmentsRepository } from '../appointments/appointments.repository'
import { transition } from '../appointments/lifecycle'
import { FinanceSupport } from '../billing/finance.support'
import { toPaise } from '../billing/money'
import { NotificationsService } from '../notifications/notifications.service'
import { GatewayService } from './gateway.service'
import { CHECK_MS, decisivePayment, EXPIRED_REASON, GRACE_MS, inProgress, lateCheckAt, methodDetail } from './online-payments.logic'
import { RAZORPAY, RazorpayClient, RazorpayPayment } from './razorpay.client'

// Where a change came from: the app's callback, a Razorpay webhook, a check this server made, staff, or a time limit.
export type PaymentSource = 'app' | 'webhook' | 'reconcile' | 'staff' | 'system'

const OVERLAPS = ['appointments_practitioner_no_overlap', 'appointments_patient_no_overlap']

const paymentSelect = {
  id: true, orgId: true, reference: true, patientId: true, accountId: true, appointmentId: true, branchId: true, live: true, amount: true, currency: true, status: true,
  razorpayOrderId: true, razorpayPaymentId: true, errorCode: true, errorMessage: true, expiresAt: true, createdAt: true,
} as const

// The only place a transaction changes state. Everything that hears from Razorpay (callback, webhook, check) ends here,
// under a lock on the transaction, so the same news arriving twice or out of order changes nothing the second time.
@Injectable()
export class SettlementService {
  private readonly logger = new Logger('OnlinePayments')

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: GatewayService,
    private readonly finance: FinanceSupport,
    private readonly appointments: AppointmentsRepository,
    private readonly notifications: NotificationsService,
    private readonly live: LiveService,
    private readonly audit: AuditService,
    @Inject(RAZORPAY) private readonly razorpay: RazorpayClient,
  ) {}

  async lock(tx: Tx, id: string) {
    await tx.$queryRaw`select id from online_payments where id = ${id}::uuid for update`
    return tx.onlinePayment.findUniqueOrThrow({ where: { id }, select: paymentSelect })
  }

  event(tx: Tx, onlinePaymentId: string, action: string, source: PaymentSource, note = '', actorId: string | null = null) {
    return tx.onlinePaymentEvent.create({ data: { onlinePaymentId, action, source, note: note.slice(0, 500), actorId } })
  }

  // Asks Razorpay what happened to an order and applies the answer. Returns the attempt that decides it, if any.
  async check(id: string, source: PaymentSource, actorId: string | null = null): Promise<RazorpayPayment | null> {
    const row = await this.prisma.onlinePayment.findUniqueOrThrow({ where: { id }, select: { orgId: true, live: true, razorpayOrderId: true } })
    if (!row.razorpayOrderId) return null
    const keys = await this.gateway.credentials(row.orgId, row.live)
    if (!keys) return null
    const payment = decisivePayment(await this.razorpay.orderPayments(keys, row.razorpayOrderId))
    if (payment) await this.apply(id, payment, source, actorId)
    return payment
  }

  // Applies one Razorpay payment to the transaction whose order it belongs to.
  async apply(id: string, payment: RazorpayPayment, source: PaymentSource, actorId: string | null = null) {
    try {
      await this.live.publish(await this.prisma.transaction((tx) => this.applyIn(tx, id, payment, source, actorId, true)))
    } catch (error) {
      if (!violatedConstraint(error, OVERLAPS)) throw error
      // The time was given to someone else between the check and the change: keep the money, leave the visit cancelled.
      await this.live.publish(await this.prisma.transaction((tx) => this.applyIn(tx, id, payment, source, actorId, false)))
    }
  }

  private async applyIn(tx: Tx, id: string, payment: RazorpayPayment, source: PaymentSource, actorId: string | null, mayReinstate: boolean): Promise<LiveEvent[]> {
    const row = await this.lock(tx, id)
    if (row.status === 'paid') return []
    // More than was asked is possible (the customer may bear Razorpay's fee); less, or another order, never is.
    if (payment.order_id !== row.razorpayOrderId || payment.currency !== row.currency || payment.amount < toPaise(row.amount)) {
      this.logger.error({ reference: row.reference, razorpayPaymentId: payment.id }, 'Razorpay payment does not match its order')
      await this.event(tx, id, 'mismatch', source, `${payment.id} does not match this order and was not accepted.`, actorId)
      return []
    }
    if (payment.captured) return this.settle(tx, row, payment, source, actorId, mayReinstate)
    if (payment.status === 'failed' || payment.status === 'refunded') return this.attemptFailed(tx, row, payment, source, actorId)
    await tx.onlinePayment.update({ where: { id }, data: { method: payment.method, methodDetail: methodDetail(payment), nextCheckAt: new Date(Date.now() + CHECK_MS / 2) } })
    return [this.changed(row)]
  }

  private async settle(tx: Tx, row: Awaited<ReturnType<SettlementService['lock']>>, payment: RazorpayPayment, source: PaymentSource, actorId: string | null, mayReinstate: boolean) {
    const { orgId } = row
    const paidAt = new Date(payment.created_at * 1000)
    const appointment = await this.lockAppointment(tx, orgId, row.appointmentId)
    const receiptNumber = await this.finance.reference(tx, orgId, 'receipt_number', 'REC-')
    const ledger = await tx.payment.create({
      data: {
        orgId, reference: await this.finance.reference(tx, orgId, 'payment_reference', 'PAY-'), receiptNumber, patientId: row.patientId, branchId: row.branchId, amount: row.amount,
        channel: 'Gateway', payer: 'Patient Direct (Self)', purpose: 'advance', txnReference: payment.id,
        narration: `${row.live ? '' : 'TEST MODE · '}Paid online for ${appointment.reference} (${row.reference})`, receivedAt: paidAt,
      },
      select: { id: true },
    })
    await tx.onlinePayment.update({
      where: { id: row.id },
      data: { status: 'paid', razorpayPaymentId: payment.id, method: payment.method, methodDetail: methodDetail(payment), errorCode: null, errorMessage: null, paidAt, paymentId: ledger.id, nextCheckAt: null },
    })
    await this.event(tx, row.id, 'paid', source, `${payment.id} · ${receiptNumber}`, actorId)
    await this.audit.record({ action: 'online_payment.paid', entityType: 'online_payment', entityId: row.id, orgId, actorUserId: actorId, details: { reference: row.reference, razorpayPaymentId: payment.id, receiptNumber, source } }, null, tx)

    const events = [this.changed(row)]
    // Released for lack of payment, not cancelled by anyone: the visit can still be given back.
    const released = appointment.status === 'cancelled' && appointment.closedReason === EXPIRED_REASON && appointment.startsAt > new Date()
    const confirm = appointment.status === 'pending' || (released && mayReinstate)
    if (confirm) {
      const status = 'confirmed'
      await this.appointments.update(tx, row.appointmentId, { status, closedReason: null })
      await this.appointments.addEvent(tx, { appointmentId: row.appointmentId, action: 'paid_online', fromStatus: appointment.status, toStatus: status, reason: `Paid online · ${row.reference}`, actorAccountId: row.accountId })
      // The clinic hears of the booking now, not while it was only a held slot.
      events.push(...(await this.notifications.appointmentChanged(tx, { appointmentId: row.appointmentId, notice: 'booked', by: 'patient' })))
    }
    const visitLost = !confirm && appointment.status === 'cancelled'
    if (visitLost) await this.event(tx, row.id, 'needs_review', 'system', 'Paid after the visit was cancelled. Rebook the patient or refund the payment.')
    events.push(...(await this.notice(tx, row, visitLost ? 'payment_unplaced' : 'payment_received')))
    return events
  }

  private async attemptFailed(tx: Tx, row: Awaited<ReturnType<SettlementService['lock']>>, payment: RazorpayPayment, source: PaymentSource, actorId: string | null) {
    const errorCode = payment.status === 'refunded' ? 'RETURNED' : (payment.error_code ?? 'PAYMENT_FAILED').slice(0, 60)
    const errorMessage = (payment.status === 'refunded' ? 'The payment came too late, so Razorpay returned the money.' : payment.error_description || 'The payment did not go through.').slice(0, 300)
    const note = `${payment.id} · ${errorMessage}`
    // The callback, the webhook and every later check report the same attempt.
    if (await tx.onlinePaymentEvent.findFirst({ where: { onlinePaymentId: row.id, action: 'attempt_failed', note: { startsWith: payment.id } }, select: { id: true } })) return []
    await this.event(tx, row.id, 'attempt_failed', source, note, actorId)
    await tx.onlinePayment.update({
      where: { id: row.id },
      data: { ...(row.status === 'pending' && { status: 'failed' }), method: payment.method, methodDetail: methodDetail(payment), errorCode, errorMessage },
    })
    return [this.changed(row)]
  }

  // Ends an unpaid booking and frees its slot. A visit the clinic has confirmed or checked in is left alone.
  async release(tx: Tx, id: string, how: { reason: string; status: OnlinePaymentStatus; source: PaymentSource; action: string; accountId?: string; error?: { code: string; message: string } }): Promise<LiveEvent[]> {
    const row = await this.lock(tx, id)
    if (row.status === 'paid' || row.status === 'cancelled') return []
    const now = new Date()
    await tx.onlinePayment.update({
      where: { id },
      data: { status: how.status, expiresAt: row.expiresAt < now ? row.expiresAt : now, nextCheckAt: row.razorpayOrderId ? lateCheckAt(row.createdAt, now) : null, ...(how.error && { errorCode: how.error.code, errorMessage: how.error.message }) },
    })
    await this.event(tx, id, how.action, how.source, how.reason)
    const events = [this.changed(row)]
    const appointment = await this.lockAppointment(tx, row.orgId, row.appointmentId)
    if (appointment.status === 'pending') {
      const status = transition('cancel', appointment.status)
      await this.appointments.update(tx, row.appointmentId, { status, closedReason: how.reason })
      await this.appointments.addEvent(tx, { appointmentId: row.appointmentId, action: how.action, fromStatus: appointment.status, toStatus: status, reason: how.reason, actorAccountId: how.accountId })
      events.push(...(await this.notifications.appointmentChanged(tx, { appointmentId: row.appointmentId, by: 'patient' })))
      if (how.source === 'system' && !how.error) events.push(...(await this.notice(tx, row, 'payment_expired')))
    }
    return events
  }

  // The worker's look at one unpaid transaction: apply what Razorpay says, then free the slot if its time is up.
  async reconcile(id: string, now = new Date()) {
    let attempt: RazorpayPayment | null = null
    let reachable = true
    try {
      attempt = await this.check(id, 'reconcile')
    } catch (error) {
      reachable = false
      this.logger.warn({ err: error, onlinePaymentId: id }, 'Could not check a payment with Razorpay')
    }
    const row = await this.prisma.onlinePayment.findUniqueOrThrow({ where: { id }, select: { ...paymentSelect, appointment: { select: { status: true } } } })
    if (row.status === 'paid') return
    const closed = row.status === 'cancelled' || (row.status === 'failed' && row.appointment.status !== 'pending')
    if (closed) {
      await this.prisma.onlinePayment.updateMany({ where: { id, status: { not: 'paid' } }, data: { nextCheckAt: lateCheckAt(row.createdAt, now) } })
      return
    }
    // Cancelled by the clinic while the patient was still paying.
    const over = now >= row.expiresAt || row.appointment.status === 'cancelled'
    const undecided = (!reachable || inProgress(attempt)) && now.getTime() < row.expiresAt.getTime() + GRACE_MS
    if (!over || undecided) {
      const next = new Date(now.getTime() + CHECK_MS / 2)
      await this.prisma.onlinePayment.updateMany({ where: { id, status: { not: 'paid' } }, data: { nextCheckAt: !over && next > row.expiresAt ? row.expiresAt : next } })
      return
    }
    const events = await this.prisma.transaction((tx) => this.release(tx, id, { reason: EXPIRED_REASON, status: row.status === 'failed' ? 'failed' : 'cancelled', source: 'system', action: 'payment_expired' }))
    await this.live.publish(events)
  }

  changed(row: { id: string; orgId: string; branchId: string; patientId: string }): LiveEvent {
    return { topic: 'payments', orgId: row.orgId, entityId: row.id, branchId: row.branchId, patientId: row.patientId }
  }

  notice(tx: Tx, row: { id: string }, kind: Parameters<NotificationsService['paymentChanged']>[1]['kind'], amount?: number) {
    return this.notifications.paymentChanged(tx, { onlinePaymentId: row.id, kind, amount })
  }

  private async lockAppointment(tx: Tx, orgId: string, id: string) {
    await this.appointments.lock(tx, orgId, id)
    return tx.appointment.findUniqueOrThrow({ where: { id }, select: { reference: true, status: true, closedReason: true, startsAt: true } })
  }
}
