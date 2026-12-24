import { Inject, Injectable, Logger } from '@nestjs/common'
import { AppError, badRequest, conflict, notFound, unprocessable } from '../../common/errors/app-error'
import { LiveEvent, LiveService } from '../../common/realtime/live.service'
import { ENV, Env } from '../../config/env'
import { PrismaService, Tx } from '../../database/prisma.service'
import type { Prisma } from '../../generated/prisma/client'
import { FinanceSupport } from '../billing/finance.support'
import { rupees, toPaise } from '../billing/money'
import { ProviderError } from '../messaging/providers'
import { localDate, localMinute, minuteToTime } from '../scheduling/clinic-time'
import { GatewayService } from './gateway.service'
import { CHECK_MS, checkoutSignatureValid, HOLD_MS, inProgress } from './online-payments.logic'
import type { PatientPaymentsQuery, VerifyInput } from './online-payments.schemas'
import { RAZORPAY, RazorpayClient, RazorpayPayment } from './razorpay.client'
import { SettlementService } from './settlement.service'

const patientSelect = {
  id: true, reference: true, status: true, live: true, amount: true, tax: true, currency: true, razorpayOrderId: true, razorpayPaymentId: true, method: true, methodDetail: true,
  errorMessage: true, expiresAt: true, paidAt: true, refundedAmount: true, refundState: true, createdAt: true, orgId: true,
  payment: { select: { receiptNumber: true } },
  patient: { select: { fullName: true, mrn: true } },
  account: { select: { fullName: true, email: true, mobile: true } },
  organisation: { select: { displayName: true } },
  branch: { select: { name: true, addressLine1: true, city: true, phone: true } },
  appointment: { select: { id: true, reference: true, status: true, startsAt: true, service: { select: { name: true } }, practitioner: { select: { displayName: true } } } },
  refunds: { select: { amount: true, status: true, razorpayRefundId: true, createdAt: true, completedAt: true }, orderBy: { createdAt: 'asc' } },
} as const satisfies Prisma.OnlinePaymentSelect

type Row = Prisma.OnlinePaymentGetPayload<{ select: typeof patientSelect }>

export interface NewCheckout {
  orgId: string
  patientId: string
  accountId: string
  appointmentId: string
  branchId: string
  live: boolean
  // In paise.
  total: number
  tax: number
}

// The patient's side of an online payment: opening it, reporting back from checkout, and reading it afterwards.
@Injectable()
export class CheckoutService {
  private readonly logger = new Logger('OnlineCheckout')

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: GatewayService,
    private readonly settlement: SettlementService,
    private readonly finance: FinanceSupport,
    private readonly live: LiveService,
    @Inject(RAZORPAY) private readonly razorpay: RazorpayClient,
    @Inject(ENV) private readonly env: Env,
  ) {}

  offer(orgId: string) {
    return this.gateway.offer(orgId)
  }

  // Written in the transaction that holds the slot, so there is never a held slot without its payment.
  async open(tx: Tx, input: NewCheckout, now: Date) {
    const { total, tax, ...rest } = input
    const reference = await this.finance.reference(tx, input.orgId, 'online_payment_reference', 'TXN-')
    const row = await tx.onlinePayment.create({
      data: { ...rest, reference, amount: rupees(total), tax: rupees(tax), expiresAt: new Date(now.getTime() + HOLD_MS), nextCheckAt: new Date(now.getTime() + CHECK_MS) },
      select: { id: true, orgId: true, branchId: true, patientId: true },
    })
    await this.settlement.event(tx, row.id, 'created', 'app')
    return { id: row.id, event: this.settlement.changed(row) }
  }

  // Creates the Razorpay order once the hold is committed. Without an order there is nothing to pay, so the slot is
  // given back.
  async createOrder(id: string) {
    const row = await this.prisma.onlinePayment.findUniqueOrThrow({ where: { id }, select: { orgId: true, live: true, amount: true, currency: true, reference: true, appointment: { select: { reference: true } } } })
    try {
      const keys = await this.gateway.credentials(row.orgId, row.live)
      if (!keys) throw new ProviderError('rejected', 'GATEWAY_NOT_CONNECTED', 'Razorpay was disconnected.')
      const order = await this.razorpay.createOrder(keys, {
        amount: toPaise(row.amount),
        currency: row.currency,
        receipt: id.replaceAll('-', ''),
        // Ids only: nothing about the patient or the visit leaves for Razorpay's dashboard.
        notes: { transaction: row.reference, booking: row.appointment.reference },
      })
      await this.prisma.onlinePayment.update({ where: { id }, data: { razorpayOrderId: order.id } })
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      this.logger.error({ code: error.code, onlinePaymentId: id }, 'Razorpay order could not be created')
      await this.live.publish(
        await this.prisma.transaction((tx) => this.settlement.release(tx, id, { reason: 'Online payment could not be started', status: 'failed', source: 'system', action: 'order_failed', error: { code: error.code.slice(0, 60), message: error.message.slice(0, 300) } })),
      )
      throw new AppError(503, 'PAYMENT_NOT_STARTED', 'Online payment is not available right now, so nothing was booked or charged. Try again, or choose to pay at the clinic.')
    }
  }

  async list(accountId: string, query: PatientPaymentsQuery) {
    const where = { accountId }
    const [total, rows] = await Promise.all([
      this.prisma.onlinePayment.count({ where }),
      this.prisma.onlinePayment.findMany({ where, orderBy: { id: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize, select: patientSelect }),
    ])
    return { items: rows.map((row) => this.view(row)), page: query.page, pageSize: query.pageSize, total }
  }

  // Everything the app needs to show a payment or carry on with it, including after it was closed half-way.
  async get(accountId: string, id: string, attempt: RazorpayPayment | null = null, now = new Date()) {
    const row = await this.owned(accountId, id)
    const payable = (row.status === 'pending' || row.status === 'failed') && row.appointment.status === 'pending' && row.expiresAt > now && row.razorpayOrderId
    const keys = payable ? await this.gateway.credentials(row.orgId, row.live) : null
    return {
      ...this.view(row),
      // The bank is still deciding on an attempt: paying again now could charge the patient twice.
      processing: row.status !== 'paid' && inProgress(attempt),
      checkout: keys
        ? {
            keyId: keys.keyId,
            orderId: row.razorpayOrderId,
            amount: toPaise(row.amount),
            currency: row.currency,
            name: row.organisation.displayName,
            description: `${row.appointment.service?.name ?? 'Appointment'} · ${row.appointment.reference}`,
            prefill: { name: row.account.fullName, email: row.account.email, contact: row.account.mobile ? `+91${row.account.mobile}` : null },
          }
        : null,
    }
  }

  // What checkout reported. The signature proves Razorpay issued it for the order stored here; the payment itself is
  // then read from Razorpay, so nothing the app says about amount or status is taken on trust.
  async verify(accountId: string, id: string, input: VerifyInput) {
    const row = await this.owned(accountId, id)
    if (row.status === 'paid') return this.get(accountId, id)
    const keys = await this.gateway.credentials(row.orgId, row.live)
    if (!keys || !row.razorpayOrderId) throw conflict('PAYMENT_NOT_OPEN', 'This payment can no longer be confirmed here. If money left your account, contact the clinic.')
    if (!checkoutSignatureValid(keys.keySecret, row.razorpayOrderId, input.razorpayPaymentId, input.signature)) {
      await this.settlement.event(this.prisma, id, 'signature_rejected', 'app', input.razorpayPaymentId)
      this.logger.warn({ reference: row.reference }, 'Checkout signature did not match')
      throw badRequest('SIGNATURE_INVALID', 'We could not confirm this payment. If money left your account, it will be checked with the bank and your booking updated.')
    }
    let payment: RazorpayPayment | null = null
    try {
      payment = await this.razorpay.payment(keys, input.razorpayPaymentId)
      await this.settlement.apply(id, payment, 'app')
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      // Signed, so it exists; the webhook or the worker confirms it when Razorpay answers again.
      await this.prisma.onlinePayment.updateMany({ where: { id, status: { not: 'paid' } }, data: { nextCheckAt: new Date() } })
      return { ...(await this.get(accountId, id)), processing: true }
    }
    return this.get(accountId, id, payment)
  }

  // After checkout closed without a result, or when the app returns: ask Razorpay rather than guess.
  async sync(accountId: string, id: string) {
    await this.owned(accountId, id)
    return this.get(accountId, id, await this.ask(id))
  }

  async cancel(accountId: string, id: string) {
    const row = await this.owned(accountId, id)
    if (row.status === 'paid' || row.appointment.status !== 'pending') return this.get(accountId, id)
    const attempt = await this.ask(id)
    if (inProgress(attempt)) throw conflict('PAYMENT_PROCESSING', 'Your bank is still processing this payment. Wait for the result before cancelling.')
    await this.live.publish(await this.prisma.transaction((tx) => this.settlement.release(tx, id, { reason: 'Cancelled before paying', status: 'cancelled', source: 'app', action: 'cancelled', accountId })))
    return this.get(accountId, id)
  }

  // For a visit cancelled from the appointment screen. Called first in that transaction: the payment is always locked
  // before its visit. Returns what to do after the visit is cancelled.
  async visitCancelled(tx: Tx, appointmentId: string): Promise<() => Promise<LiveEvent[]>> {
    const found = await tx.onlinePayment.findUnique({ where: { appointmentId }, select: { id: true } })
    if (!found) return async () => []
    const row = await this.settlement.lock(tx, found.id)
    return async () => {
      if (row.status === 'paid') {
        await this.settlement.event(tx, row.id, 'needs_review', 'app', 'The patient cancelled this paid visit.')
        return [this.settlement.changed(row), ...(await this.settlement.notice(tx, row, 'paid_visit_cancelled'))]
      }
      return this.settlement.release(tx, row.id, { reason: 'Cancelled before paying', status: 'cancelled', source: 'app', action: 'cancelled' })
    }
  }

  private async ask(id: string) {
    try {
      return await this.settlement.check(id, 'app')
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      throw unprocessable('PAYMENT_STATUS_UNKNOWN', 'We could not reach the payment service. Your booking is safe; try again in a moment.')
    }
  }

  private async owned(accountId: string, id: string) {
    const row = await this.prisma.onlinePayment.findFirst({ where: { id, accountId }, select: patientSelect })
    if (!row) throw notFound('Payment not found.')
    return row
  }

  private view(row: Row) {
    const { appointment } = row
    return {
      id: row.id,
      reference: row.reference,
      status: row.status,
      test: !row.live,
      amount: Number(row.amount),
      tax: Number(row.tax),
      currency: row.currency,
      razorpayOrderId: row.razorpayOrderId,
      razorpayPaymentId: row.razorpayPaymentId,
      method: row.method,
      methodDetail: row.methodDetail,
      error: row.status === 'paid' ? null : row.errorMessage,
      expiresAt: row.expiresAt.toISOString(),
      paidAt: row.paidAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      receiptNumber: row.payment?.receiptNumber ?? null,
      refundedAmount: Number(row.refundedAmount),
      refundState: row.refundState,
      refunds: row.refunds.map((refund) => ({
        amount: Number(refund.amount), status: refund.status === 'requested' ? ('pending' as const) : refund.status, razorpayRefundId: refund.razorpayRefundId, requestedAt: refund.createdAt.toISOString(), completedAt: refund.completedAt?.toISOString() ?? null,
      })),
      clinicName: row.organisation.displayName,
      branch: row.branch,
      patientName: row.patient.fullName,
      mrn: row.patient.mrn,
      appointment: {
        id: appointment.id,
        reference: appointment.reference,
        status: appointment.status,
        date: localDate(appointment.startsAt, this.env.CLINIC_TIMEZONE),
        time: minuteToTime(localMinute(appointment.startsAt, this.env.CLINIC_TIMEZONE)),
        serviceName: appointment.service?.name ?? null,
        practitionerName: appointment.practitioner.displayName,
      },
    }
  }
}
