import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadEnv } from '../../src/config/env'
import { checkoutSignatureValid, decisivePayment, lateCheckAt, methodDetail, refundStateOf, webhookSignatureValid } from '../../src/modules/online-payments/online-payments.logic'
import { gatewaySchema, listSchema, refundSchema } from '../../src/modules/online-payments/online-payments.schemas'
import { HttpRazorpayClient, RazorpayPayment } from '../../src/modules/online-payments/razorpay.client'
import { paymentMessage } from '../../src/modules/notifications/notification.logic'

const payment = (extra: Partial<RazorpayPayment> = {}): RazorpayPayment => ({ id: 'pay_1', order_id: 'order_1', amount: 100, currency: 'INR', status: 'failed', captured: false, created_at: 10, ...extra })

describe('signatures', () => {
  // HMAC-SHA256 computed independently: printf 'order_1|pay_1' | openssl dgst -sha256 -hmac secret
  const SIGNATURE = '52115a0d3400de9e86aade1f1b6eba9e8974604f4e267a9e9a16633a4c8dd2cb'

  it('accepts only the exact order, payment and secret', () => {
    expect(checkoutSignatureValid('secret', 'order_1', 'pay_1', SIGNATURE)).toBe(true)
    expect(checkoutSignatureValid('secret', 'order_2', 'pay_1', SIGNATURE)).toBe(false)
    expect(checkoutSignatureValid('secret', 'order_1', 'pay_2', SIGNATURE)).toBe(false)
    expect(checkoutSignatureValid('other', 'order_1', 'pay_1', SIGNATURE)).toBe(false)
    expect(checkoutSignatureValid('secret', 'order_1', 'pay_1', '')).toBe(false)
  })

  it('checks a webhook over its raw bytes', () => {
    expect(webhookSignatureValid('secret', Buffer.from('order_1|pay_1'), SIGNATURE)).toBe(true)
    expect(webhookSignatureValid('secret', Buffer.from('order_1|pay_1 '), SIGNATURE)).toBe(false)
  })
})

describe('reading payments', () => {
  it('lets a captured payment decide, otherwise the latest attempt', () => {
    const captured = payment({ id: 'pay_2', captured: true, status: 'captured', created_at: 5 })
    expect(decisivePayment([payment(), captured])?.id).toBe('pay_2')
    expect(decisivePayment([payment(), payment({ id: 'pay_3', created_at: 20 })])?.id).toBe('pay_3')
    expect(decisivePayment([])).toBeNull()
  })

  it('describes a method without personal details', () => {
    expect(methodDetail(payment({ method: 'card', card: { network: 'Visa', last4: '1007' } }))).toBe('Visa •••• 1007')
    expect(methodDetail(payment({ method: 'netbanking', bank: 'HDFC' }))).toBe('HDFC')
    expect(methodDetail(payment({ method: 'upi' }))).toBeNull()
  })

  it('checks late payments less and less often, and stops after a day', () => {
    const start = new Date('2026-12-23T10:00:00Z')
    const after = (minutes: number) => new Date(start.getTime() + minutes * 60_000)
    expect(lateCheckAt(start, after(1))).toEqual(after(11))
    expect(lateCheckAt(start, after(60))).toEqual(after(120))
    expect(lateCheckAt(start, after(25 * 60))).toBeNull()
  })

  it('names how much has gone back', () => {
    expect([refundStateOf(0, 100), refundStateOf(40, 100), refundStateOf(100, 100)]).toEqual(['none', 'partial', 'full'])
  })
})

describe('what the API accepts', () => {
  it('checks the key format and keeps blank secrets out', () => {
    const base = { keyId: 'rzp_test_AbCdEf123456', keySecret: '', webhookSecret: 'x'.repeat(16), enabled: true, version: 0 }
    expect(gatewaySchema.parse(base)).toMatchObject({ keySecret: undefined })
    expect(gatewaySchema.safeParse({ ...base, keyId: 'something-else' }).success).toBe(false)
    expect(gatewaySchema.safeParse({ ...base, webhookSecret: 'short' }).success).toBe(false)
  })

  it('takes refunds in whole paise and dates in order', () => {
    const refund = { amount: 10.05, reason: 'Service cancelled', alreadyRefunded: 0 }
    expect(refundSchema.safeParse(refund).success).toBe(true)
    expect(refundSchema.safeParse({ ...refund, amount: 10.055 }).success).toBe(false)
    expect(refundSchema.safeParse({ ...refund, amount: 0.5 }).success).toBe(false)
    expect(listSchema.safeParse({ from: '2026-12-02', to: '2026-12-01' }).success).toBe(false)
  })

  it('refuses live keys unless the server says otherwise', () => {
    const env = { DATABASE_URL: 'postgresql://u:p@localhost/db', CORS_ORIGINS: 'http://localhost:5173', APP_URL: 'http://localhost:5173', TOKEN_PEPPER: 'x'.repeat(32) }
    expect(loadEnv(env).RAZORPAY_LIVE_MODE).toBe(false)
    expect(loadEnv({ ...env, RAZORPAY_LIVE_MODE: 'true' }).RAZORPAY_LIVE_MODE).toBe(true)
  })
})

describe('calling Razorpay', () => {
  const keys = { keyId: 'rzp_test_1', keySecret: 'secret' }
  const answer = (status: number, body: unknown) => {
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }))
    vi.stubGlobal('fetch', fetched)
    return fetched
  }
  afterEach(() => vi.unstubAllGlobals())

  it('creates an order that is captured automatically and never paid in parts', async () => {
    const fetched = answer(200, { id: 'order_9' })
    expect(await new HttpRazorpayClient().createOrder(keys, { amount: 118000, currency: 'INR', receipt: 'r1', notes: {} })).toEqual({ id: 'order_9' })
    const [url, init] = fetched.mock.calls[0]!
    expect(url).toBe('https://api.razorpay.com/v1/orders')
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from('rzp_test_1:secret').toString('base64')}`)
    expect(JSON.parse(init.body as string)).toMatchObject({ amount: 118000, currency: 'INR', partial_payment: false, payment: { capture: 'automatic' } })
  })

  it('sends the idempotency key with a refund', async () => {
    const fetched = answer(200, { id: 'rfnd_1' })
    await new HttpRazorpayClient().createRefund(keys, 'pay_1', { amount: 100, notes: {} }, 'abcdef0123456789')
    expect(fetched.mock.calls[0]![0]).toBe('https://api.razorpay.com/v1/payments/pay_1/refund')
    expect(fetched.mock.calls[0]![1].headers).toMatchObject({ 'X-Refund-Idempotency': 'abcdef0123456789' })
  })

  it('tells a refusal apart from an answer that never came', async () => {
    const client = new HttpRazorpayClient()
    const kind = () => client.payment(keys, 'pay_1').then(() => null, (error: { kind: string }) => error.kind)
    answer(401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } })
    expect(await kind()).toBe('auth')
    answer(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'No' } })
    expect(await kind()).toBe('rejected')
    answer(409, {})
    expect(await kind()).toBe('unknown')
    answer(502, '<html>')
    expect(await kind()).toBe('retryable')
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    expect(await kind()).toBe('unknown')
  })
})

describe('messages', () => {
  const facts = { patientName: 'Asha Rao', reference: 'TXN-000001', amount: '₹1,180', when: 'Mon, 4 Jan 2027 at 9:00 am', branchName: 'Kondapur' }

  it('tells the patient about their money and staff only when they must act', () => {
    expect(paymentMessage('payment_received', facts)).toEqual({ patient: expect.objectContaining({ title: 'Payment received' }) })
    expect(Object.keys(paymentMessage('payment_unplaced', facts))).toEqual(['patient', 'staff'])
    expect(Object.keys(paymentMessage('refund_failed', facts))).toEqual(['staff'])
  })
})
