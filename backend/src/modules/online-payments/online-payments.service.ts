import { Inject, Injectable } from '@nestjs/common'
import { conflict, notFound, unprocessable } from '../../common/errors/app-error'
import type { AccessContext } from '../../common/utils/request'
import { ENV, Env } from '../../config/env'
import { PrismaService } from '../../database/prisma.service'
import type { Prisma } from '../../generated/prisma/client'
import { rupees, toPaise } from '../billing/money'
import { ProviderError } from '../messaging/providers'
import { addDays, zonedInstant } from '../scheduling/clinic-time'
import { GatewayService } from './gateway.service'
import { OnlineRefundsService } from './online-refunds.service'
import type { PaymentFilter, PaymentListQuery, PaymentSearch } from './online-payments.schemas'
import { SettlementService } from './settlement.service'

export const MAX_EXPORT_ROWS = 5000

const OPEN_REFUND = ['requested', 'pending'] as const

const rowSelect = {
  id: true, reference: true, live: true, status: true, amount: true, tax: true, currency: true, razorpayOrderId: true, razorpayPaymentId: true, method: true, methodDetail: true, errorCode: true, errorMessage: true,
  expiresAt: true, paidAt: true, refundedAmount: true, refundState: true, createdAt: true,
  patient: { select: { id: true, fullName: true, mrn: true } },
  branch: { select: { id: true, name: true } },
  appointment: { select: { id: true, reference: true, status: true, startsAt: true, service: { select: { name: true } }, practitioner: { select: { id: true, displayName: true } } } },
  payment: { select: { id: true, reference: true, receiptNumber: true } },
  refunds: { where: { status: { in: [...OPEN_REFUND] } }, select: { amount: true } },
} as const satisfies Prisma.OnlinePaymentSelect

type Row = Prisma.OnlinePaymentGetPayload<{ select: typeof rowSelect }>

// Paid, the visit is off, and the money has not all gone back: someone has to decide.
const NEEDS_REVIEW = { status: 'paid', refundState: { not: 'full' }, appointment: { status: 'cancelled' } } as const satisfies Prisma.OnlinePaymentWhereInput

// The clinic's view of online payments. Only transactions made through the app are here; money taken at the clinic
// stays in the billing ledger and is never counted as Razorpay collections.
@Injectable()
export class OnlinePaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: GatewayService,
    private readonly settlement: SettlementService,
    private readonly refunds: OnlineRefundsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async list(access: AccessContext, query: PaymentListQuery) {
    const { where, live } = await this.where(access, query)
    const [total, rows] = await Promise.all([
      this.prisma.onlinePayment.count({ where }),
      this.prisma.onlinePayment.findMany({ where, select: rowSelect, orderBy: [{ [query.sort]: query.order }, { id: query.order }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    ])
    return { items: rows.map((row) => this.row(row)), page: query.page, pageSize: query.pageSize, total, mode: live ? 'live' : 'test' }
  }

  async export(access: AccessContext, query: PaymentSearch) {
    const { where } = await this.where(access, query)
    const rows = await this.prisma.onlinePayment.findMany({ where, select: rowSelect, orderBy: [{ [query.sort]: query.order }, { id: query.order }], take: MAX_EXPORT_ROWS + 1 })
    if (rows.length > MAX_EXPORT_ROWS) throw unprocessable('EXPORT_TOO_LARGE', `Narrow the filters: an export holds at most ${MAX_EXPORT_ROWS} transactions.`)
    return rows.map((row) => this.row(row))
  }

  async summary(access: AccessContext, filter: PaymentFilter) {
    const { where, live } = await this.where(access, filter)
    const paid = { AND: [where, { status: 'paid' as const }] }
    const [statuses, byBranch, byMethod, openRefunds, review, branches] = await Promise.all([
      this.prisma.onlinePayment.groupBy({ by: ['status'], where, _count: { _all: true }, _sum: { amount: true, refundedAmount: true } }),
      this.prisma.onlinePayment.groupBy({ by: ['branchId'], where: paid, _count: { _all: true }, _sum: { amount: true, refundedAmount: true } }),
      this.prisma.onlinePayment.groupBy({ by: ['method'], where: paid, _count: { _all: true }, _sum: { amount: true, refundedAmount: true } }),
      this.prisma.onlineRefund.aggregate({ where: { status: { in: [...OPEN_REFUND] }, onlinePayment: where }, _count: { _all: true }, _sum: { amount: true } }),
      this.prisma.onlinePayment.count({ where: { AND: [where, NEEDS_REVIEW] } }),
      this.prisma.branch.findMany({ where: { orgId: access.orgId }, select: { id: true, name: true } }),
    ])
    const count = (status: string) => statuses.find((entry) => entry.status === status)?._count._all ?? 0
    const money = (sum: { amount: Prisma.Decimal | null; refundedAmount: Prisma.Decimal | null }) => {
      const collected = toPaise(sum.amount ?? 0)
      const refunded = toPaise(sum.refundedAmount ?? 0)
      return { collected: rupees(collected), refunded: rupees(refunded), net: rupees(collected - refunded) }
    }
    const names = new Map(branches.map((branch) => [branch.id, branch.name]))
    return {
      mode: live ? 'live' : 'test',
      total: statuses.reduce((sum, entry) => sum + entry._count._all, 0),
      paid: count('paid'),
      failed: count('failed'),
      pending: count('pending'),
      cancelled: count('cancelled'),
      ...money(statuses.find((entry) => entry.status === 'paid')?._sum ?? { amount: null, refundedAmount: null }),
      openRefunds: { count: openRefunds._count._all, amount: Number(openRefunds._sum.amount ?? 0) },
      needsReview: review,
      branches: byBranch.map((entry) => ({ id: entry.branchId, name: names.get(entry.branchId) ?? '', count: entry._count._all, ...money(entry._sum) })).sort((a, b) => b.collected - a.collected),
      methods: byMethod.map((entry) => ({ method: entry.method, count: entry._count._all, ...money(entry._sum) })).sort((a, b) => b.collected - a.collected),
    }
  }

  async get(access: AccessContext, id: string) {
    const row = await this.prisma.onlinePayment.findFirst({
      where: { id, ...this.scope(access) },
      select: {
        ...rowSelect,
        account: { select: { fullName: true, mobile: true, email: true } },
        refunds: {
          orderBy: { createdAt: 'asc' },
          select: { id: true, amount: true, status: true, razorpayRefundId: true, errorMessage: true, createdAt: true, completedAt: true, requestedBy: { select: { fullName: true } }, refund: { select: { reference: true, reason: true, notes: true } } },
        },
        events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, action: true, source: true, note: true, createdAt: true, actor: { select: { fullName: true } } } },
      },
    })
    if (!row) throw notFound('Transaction not found.')
    const taken = row.refunds.filter((refund) => refund.status !== 'failed').reduce((sum, refund) => sum + toPaise(refund.amount), 0)
    return {
      ...this.row({ ...row, refunds: row.refunds.filter((refund) => refund.status === 'requested' || refund.status === 'pending') }),
      payer: row.account,
      // Refunded, or on its way back; the rest can still be refunded.
      alreadyRefunded: rupees(taken),
      refundable: row.status === 'paid' ? rupees(toPaise(row.amount) - taken) : 0,
      refunds: row.refunds.map((refund) => ({
        id: refund.id, reference: refund.refund.reference, reason: refund.refund.reason, notes: refund.refund.notes, amount: Number(refund.amount), status: refund.status, razorpayRefundId: refund.razorpayRefundId,
        error: refund.errorMessage, requestedBy: refund.requestedBy?.fullName ?? null, requestedAt: refund.createdAt, completedAt: refund.completedAt,
      })),
      events: row.events.map(({ actor, createdAt, ...event }) => ({ ...event, by: actor?.fullName ?? null, at: createdAt })),
    }
  }

  // "Check with Razorpay": for a payment or refund whose news never arrived.
  async sync(access: AccessContext, id: string, actorUserId: string) {
    const row = await this.prisma.onlinePayment.findFirst({ where: { id, ...this.scope(access) }, select: { live: true } })
    if (!row) throw notFound('Transaction not found.')
    if (!(await this.gateway.credentials(access.orgId, row.live))) throw unprocessable('GATEWAY_NOT_CONNECTED', `Connect the Razorpay ${row.live ? 'live' : 'test'} keys to check this transaction.`)
    try {
      await this.settlement.check(id, 'staff', actorUserId)
      await this.refunds.check(access.orgId, id, 'staff')
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      throw conflict('RAZORPAY_UNAVAILABLE', `Razorpay could not be asked: ${error.message}`)
    }
    return this.get(access, id)
  }

  async assertInScope(access: AccessContext, id: string) {
    if (!(await this.prisma.onlinePayment.count({ where: { id, ...this.scope(access) } }))) throw notFound('Transaction not found.')
  }

  private scope(access: AccessContext): Prisma.OnlinePaymentWhereInput {
    return { orgId: access.orgId, ...(access.branchScope === 'all' ? {} : { branchId: { in: [...access.branchScope] } }) }
  }

  private async where(access: AccessContext, filter: PaymentFilter & Partial<PaymentSearch>) {
    const live = filter.mode ? filter.mode === 'live' : await this.gateway.mode(access.orgId)
    const contains = { contains: filter.query, mode: 'insensitive' as const }
    const zone = this.env.CLINIC_TIMEZONE
    const refund: Record<NonNullable<PaymentSearch['refund']>, Prisma.OnlinePaymentWhereInput> = {
      none: { refundState: 'none' },
      partial: { refundState: 'partial' },
      full: { refundState: 'full' },
      open: { refunds: { some: { status: { in: [...OPEN_REFUND] } } } },
      review: NEEDS_REVIEW,
    }
    const where: Prisma.OnlinePaymentWhereInput = {
      AND: [
        this.scope(access),
        { live },
        filter.branchId ? { branchId: filter.branchId } : {},
        filter.method ? { method: filter.method } : {},
        filter.status ? { status: filter.status } : {},
        filter.refund ? refund[filter.refund] : {},
        filter.from ? { createdAt: { gte: zonedInstant(filter.from, 0, zone) } } : {},
        filter.to ? { createdAt: { lt: zonedInstant(addDays(filter.to, 1), 0, zone) } } : {},
        filter.query
          ? { OR: [{ reference: contains }, { razorpayPaymentId: contains }, { razorpayOrderId: contains }, { appointment: { reference: contains } }, { patient: { fullName: contains } }, { patient: { mrn: contains } }] }
          : {},
      ],
    }
    return { where, live }
  }

  private row(row: Row) {
    const { refunds, appointment, payment, ...rest } = row
    return {
      ...rest,
      amount: Number(row.amount),
      tax: Number(row.tax),
      refundedAmount: Number(row.refundedAmount),
      refundPending: rupees(refunds.reduce((sum, refund) => sum + toPaise(refund.amount), 0)),
      needsReview: row.status === 'paid' && row.refundState !== 'full' && appointment.status === 'cancelled',
      booking: { id: appointment.id, reference: appointment.reference, status: appointment.status, startsAt: appointment.startsAt, serviceName: appointment.service?.name ?? null },
      therapist: { id: appointment.practitioner.id, name: appointment.practitioner.displayName },
      ledger: payment,
    }
  }
}
