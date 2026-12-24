import { Injectable } from '@nestjs/common'
import { clip, httpError, ProviderError } from '../messaging/providers'

export interface RazorpayKeys {
  keyId: string
  keySecret: string
}

// The parts of Razorpay's entities this API reads. Amounts are in paise, times in unix seconds.
export interface RazorpayPayment {
  id: string
  order_id: string | null
  amount: number
  currency: string
  status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed'
  captured: boolean
  method?: string | null
  card?: { network?: string | null; last4?: string | null } | null
  bank?: string | null
  wallet?: string | null
  amount_refunded?: number | null
  error_code?: string | null
  error_description?: string | null
  created_at: number
}

export interface RazorpayRefund {
  id: string
  payment_id: string
  amount: number
  status: 'pending' | 'processed' | 'failed'
  // Razorpay sends an empty list when there are no notes.
  notes?: Record<string, string> | unknown[] | null
}

export interface OrderRequest {
  amount: number
  currency: string
  receipt: string
  notes: Record<string, string>
}

export interface RefundRequest {
  amount: number
  notes: Record<string, string>
}

export interface RazorpayClient {
  // Rejects with an "auth" ProviderError when the keys are not accepted.
  verify(keys: RazorpayKeys): Promise<void>
  createOrder(keys: RazorpayKeys, order: OrderRequest): Promise<{ id: string }>
  orderPayments(keys: RazorpayKeys, orderId: string): Promise<RazorpayPayment[]>
  payment(keys: RazorpayKeys, paymentId: string): Promise<RazorpayPayment>
  // The same idempotency key always leads to the same refund, however often it is sent.
  createRefund(keys: RazorpayKeys, paymentId: string, refund: RefundRequest, idempotencyKey: string): Promise<RazorpayRefund>
  paymentRefunds(keys: RazorpayKeys, paymentId: string): Promise<RazorpayRefund[]>
}

export const RAZORPAY = Symbol('RAZORPAY')

const BASE = 'https://api.razorpay.com/v1'
const TIMEOUT_MS = 10_000
// A payment authorised later than this is not captured: Razorpay returns the money, since the slot is long gone.
const CAPTURE_MINUTES = 20

@Injectable()
export class HttpRazorpayClient implements RazorpayClient {
  async verify(keys: RazorpayKeys) {
    await this.call(keys, 'GET', '/orders?count=1')
  }

  createOrder(keys: RazorpayKeys, order: OrderRequest) {
    const payment = { capture: 'automatic', capture_options: { automatic_expiry_period: CAPTURE_MINUTES, manual_expiry_period: CAPTURE_MINUTES, refund_speed: 'normal' } }
    return this.call<{ id: string }>(keys, 'POST', '/orders', { ...order, partial_payment: false, payment })
  }

  async orderPayments(keys: RazorpayKeys, orderId: string) {
    return (await this.call<{ items: RazorpayPayment[] }>(keys, 'GET', `/orders/${encodeURIComponent(orderId)}/payments`)).items
  }

  payment(keys: RazorpayKeys, paymentId: string) {
    return this.call<RazorpayPayment>(keys, 'GET', `/payments/${encodeURIComponent(paymentId)}`)
  }

  createRefund(keys: RazorpayKeys, paymentId: string, refund: RefundRequest, idempotencyKey: string) {
    return this.call<RazorpayRefund>(keys, 'POST', `/payments/${encodeURIComponent(paymentId)}/refund`, { ...refund, speed: 'normal' }, { 'X-Refund-Idempotency': idempotencyKey })
  }

  async paymentRefunds(keys: RazorpayKeys, paymentId: string) {
    return (await this.call<{ items: RazorpayRefund[] }>(keys, 'GET', `/payments/${encodeURIComponent(paymentId)}/refunds?count=100`)).items
  }

  private async call<T>(keys: RazorpayKeys, method: 'GET' | 'POST', path: string, body?: object, headers: Record<string, string> = {}): Promise<T> {
    let response: Response
    let text: string
    try {
      response = await fetch(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Basic ${Buffer.from(`${keys.keyId}:${keys.keySecret}`).toString('base64')}`, ...(body && { 'Content-Type': 'application/json' }), ...headers },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      text = await response.text()
    } catch {
      throw new ProviderError('unknown', 'RAZORPAY_UNREACHABLE', 'Razorpay did not answer.')
    }
    let data: unknown = null
    try {
      data = JSON.parse(text)
    } catch {
      // Error pages from a proxy are not JSON; the status still says what happened.
    }
    if (response.ok && data) return data as T
    if (response.ok) throw new ProviderError('unknown', 'RAZORPAY_UNREADABLE', 'Razorpay sent an answer that could not be read.')
    const error = (data as { error?: { code?: string; description?: string } } | null)?.error
    // 409: the same refund is still being handled by an earlier request, so its outcome is not known yet.
    if (response.status === 409) throw new ProviderError('unknown', 'RAZORPAY_BUSY', 'Razorpay is still working on this request.')
    throw httpError(response.status, error?.code ?? `RAZORPAY_${response.status}`, clip(error?.description ?? `Razorpay returned HTTP ${response.status}.`))
  }
}
