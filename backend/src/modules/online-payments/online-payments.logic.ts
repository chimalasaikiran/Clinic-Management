import { createHmac, timingSafeEqual } from 'node:crypto'
import type { RazorpayPayment } from './razorpay.client'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

// How long a slot is held for an unpaid booking.
export const HOLD_MS = 15 * MINUTE
// Extra time for a payment the bank is still deciding on when the hold runs out.
export const GRACE_MS = 12 * MINUTE
export const CHECK_MS = 2 * MINUTE
// How long an unpaid, closed transaction is still checked for money that arrived late.
const LATE_CHECK_MS = 24 * HOUR
// Razorpay's smallest order.
export const MIN_PAISE = 100

export const EXPIRED_REASON = 'Online payment not completed in time'

const hmac = (secret: string, value: string | Buffer) => createHmac('sha256', secret).update(value).digest('hex')

function sameSignature(expected: string, given: string) {
  const left = Buffer.from(expected)
  const right = Buffer.from(given)
  return left.length === right.length && timingSafeEqual(left, right)
}

// What checkout hands the app after a payment. `orderId` must be the one stored here, never the one the app sent.
export const checkoutSignatureValid = (secret: string, orderId: string, paymentId: string, signature: string) => sameSignature(hmac(secret, `${orderId}|${paymentId}`), signature)

export const webhookSignatureValid = (secret: string, rawBody: Buffer, signature: string) => sameSignature(hmac(secret, rawBody), signature)

export const isLiveKey = (keyId: string) => keyId.startsWith('rzp_live_')

// The payment that decides an order: a captured one, otherwise the latest attempt.
export function decisivePayment(payments: RazorpayPayment[]): RazorpayPayment | null {
  return payments.find((payment) => payment.captured) ?? payments.toSorted((a, b) => b.created_at - a.created_at)[0] ?? null
}

// The bank or Razorpay has not finished with this attempt.
export const inProgress = (payment: RazorpayPayment | null) => payment?.status === 'created' || payment?.status === 'authorized'

export function methodDetail(payment: RazorpayPayment): string | null {
  if (payment.card?.last4) return [payment.card.network, `•••• ${payment.card.last4}`].filter(Boolean).join(' ')
  return payment.bank || payment.wallet || null
}

// Waits as long again as it has already been, so checks thin out over time.
const backOff = (since: Date, now: Date, least: number, most: number) => new Date(now.getTime() + Math.min(Math.max(now.getTime() - since.getTime(), least), most))

export function lateCheckAt(createdAt: Date, now: Date): Date | null {
  return now.getTime() - createdAt.getTime() > LATE_CHECK_MS ? null : backOff(createdAt, now, 10 * MINUTE, 6 * HOUR)
}

export const refundCheckAt = (createdAt: Date, now: Date) => backOff(createdAt, now, CHECK_MS, 6 * HOUR)

export const refundStateOf = (refunded: number, total: number) => (refunded <= 0 ? 'none' : refunded < total ? 'partial' : 'full')
