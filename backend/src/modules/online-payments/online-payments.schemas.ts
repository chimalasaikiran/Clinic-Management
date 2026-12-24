import { z } from 'zod'
import { isoDate, pagination, uuid } from '../../common/validation/validation'
import { REFUND_REASONS } from '../billing/billing.constants'

const secret = (label: string, min: number) =>
  z
    .string()
    .trim()
    .max(200, 'Use at most 200 characters.')
    .refine((value) => !value || value.length >= min, `${label} must be at least ${min} characters.`)
    .nullish()
    // Left blank: keep the saved one.
    .transform((value) => value || undefined)

export const gatewaySchema = z.object({
  keyId: z.string({ error: 'Enter the key ID.' }).trim().regex(/^rzp_(test|live)_[A-Za-z0-9]{8,40}$/, 'Enter a key ID such as rzp_test_…'),
  keySecret: secret('The key secret', 8),
  webhookSecret: secret('The webhook secret', 16),
  enabled: z.boolean({ error: 'Choose whether patients can pay online.' }),
  version: z.number().int().min(0),
})

export const versionSchema = z.object({ version: z.coerce.number().int().min(0) })

const filters = {
  query: z.string().trim().max(100).default(''),
  from: isoDate.optional(),
  to: isoDate.optional(),
  branchId: uuid.optional(),
  method: z.string().trim().max(20).optional(),
  // Defaults to the mode of the connected keys, so test payments never mix with real ones.
  mode: z.enum(['test', 'live']).optional(),
}

const ordered = <T extends { from?: string; to?: string }>(value: T) => !value.from || !value.to || value.from <= value.to
const ORDER_ERROR = { path: ['to'], error: 'The end date must not be before the start date.' }

const search = {
  ...filters,
  status: z.enum(['pending', 'paid', 'failed', 'cancelled']).optional(),
  // "review": paid, but the visit is cancelled and the money has not all gone back.
  refund: z.enum(['none', 'partial', 'full', 'open', 'review']).optional(),
  sort: z.enum(['createdAt', 'amount']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
}

export const summarySchema = z.object(filters).refine(ordered, ORDER_ERROR)
export const exportSchema = z.object(search).refine(ordered, ORDER_ERROR)
export const listSchema = pagination(100).extend(search).refine(ordered, ORDER_ERROR)

export const refundSchema = z.object({
  amount: z
    .number({ error: 'Enter the refund amount.' })
    .min(1, 'The smallest refund is ₹1.')
    .max(9_999_999.99)
    .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, 'Use at most two decimals.'),
  reason: z.enum(REFUND_REASONS, { error: 'Choose a reason.' }),
  notes: z.string().trim().max(500, 'Use at most 500 characters.').default(''),
  // What the person saw as already refunded or on its way. If it has changed since, the refund is refused.
  alreadyRefunded: z.number().min(0),
})

export const verifySchema = z.object({
  razorpayPaymentId: z.string().regex(/^pay_[A-Za-z0-9]{6,34}$/),
  signature: z.string().regex(/^[a-f0-9]{64}$/),
})

export const patientPaymentsSchema = pagination(50)

export type GatewayInput = z.infer<typeof gatewaySchema>
export type PaymentFilter = z.infer<typeof summarySchema>
export type PaymentSearch = z.infer<typeof exportSchema>
export type PaymentListQuery = z.infer<typeof listSchema>
export type OnlineRefundInput = z.infer<typeof refundSchema>
export type VerifyInput = z.infer<typeof verifySchema>
export type PatientPaymentsQuery = z.infer<typeof patientPaymentsSchema>
