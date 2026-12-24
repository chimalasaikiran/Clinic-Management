import { createHmac } from 'node:crypto'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { LiveEvent, LiveService } from '../../src/common/realtime/live.service'
import { ProviderError } from '../../src/modules/messaging/providers'
import { RAZORPAY, RazorpayClient, RazorpayKeys, RazorpayPayment, RazorpayRefund, RefundRequest } from '../../src/modules/online-payments/razorpay.client'
import { ReconcileWorker } from '../../src/modules/online-payments/reconcile.worker'
import { addDays, localDate } from '../../src/modules/scheduling/clinic-time'
import { createOwner, phoneProof, resetState, startApp, stopApp, TestContext } from './helpers'

const KEY_ID = 'rzp_test_AbCdEf123456'
const KEY_SECRET = 'key-secret-0123456789'
const WEBHOOK_SECRET = 'webhook-secret-0123456789'
const MINUTE = 60_000

// Razorpay's side: orders, the attempts made on them, and refunds, with the rules its API documents. Signatures are
// made with the real algorithm, so the checks in the API are the ones production runs.
class FakeRazorpay implements RazorpayClient {
  orders = new Map<string, { amount: number; currency: string; receipt: string }>()
  payments = new Map<string, RazorpayPayment>()
  refunds = new Map<string, RazorpayRefund>()
  byKey = new Map<string, RazorpayRefund>()
  refundStatus: RazorpayRefund['status'] = 'processed'
  down = false
  // The refund is made, but the answer is lost on the way back.
  loseRefundAnswer = false
  rejectRefund: string | null = null
  private next = 0

  reset() {
    for (const store of [this.orders, this.payments, this.refunds, this.byKey]) store.clear()
    Object.assign(this, { refundStatus: 'processed', down: false, loseRefundAnswer: false, rejectRefund: null })
  }

  private id = (prefix: string) => `${prefix}_${String((this.next += 1)).padStart(14, '0')}`

  private check(keys: RazorpayKeys) {
    if (this.down) throw new ProviderError('unknown', 'RAZORPAY_UNREACHABLE', 'Razorpay did not answer.')
    if (keys.keySecret !== KEY_SECRET) throw new ProviderError('auth', 'BAD_REQUEST_ERROR', 'Authentication failed')
  }

  async verify(keys: RazorpayKeys) {
    this.check(keys)
  }

  async createOrder(keys: RazorpayKeys, order: { amount: number; currency: string; receipt: string }) {
    this.check(keys)
    const id = this.id('order')
    this.orders.set(id, order)
    return { id }
  }

  async orderPayments(keys: RazorpayKeys, orderId: string) {
    this.check(keys)
    return [...this.payments.values()].filter((payment) => payment.order_id === orderId)
  }

  async payment(keys: RazorpayKeys, paymentId: string) {
    this.check(keys)
    return this.payments.get(paymentId)!
  }

  async paymentRefunds(keys: RazorpayKeys, paymentId: string) {
    this.check(keys)
    return [...this.refunds.values()].filter((refund) => refund.payment_id === paymentId)
  }

  async createRefund(keys: RazorpayKeys, paymentId: string, refund: RefundRequest, idempotencyKey: string) {
    this.check(keys)
    if (this.rejectRefund) throw new ProviderError('rejected', 'BAD_REQUEST_ERROR', this.rejectRefund)
    const made = this.byKey.get(idempotencyKey) ?? this.refund(paymentId, refund.amount, refund.notes)
    this.byKey.set(idempotencyKey, made)
    if (this.loseRefundAnswer) throw new ProviderError('unknown', 'RAZORPAY_UNREACHABLE', 'Razorpay did not answer.')
    return made
  }

  refund(paymentId: string, amount: number, notes: RazorpayRefund['notes'] = []) {
    const refund: RazorpayRefund = { id: this.id('rfnd'), payment_id: paymentId, amount, status: this.refundStatus, notes }
    this.refunds.set(refund.id, refund)
    return refund
  }

  // What the patient does in checkout.
  attempt(orderId: string, status: RazorpayPayment['status'] = 'captured', extra: Partial<RazorpayPayment> = {}) {
    const order = this.orders.get(orderId)!
    const payment: RazorpayPayment = {
      id: this.id('pay'), order_id: orderId, amount: order.amount, currency: order.currency, status, captured: status === 'captured', method: 'card', card: { network: 'Visa', last4: '1007' },
      created_at: Math.floor(Date.now() / 1000), ...(status === 'failed' && { error_code: 'BAD_REQUEST_ERROR', error_description: 'Your payment was declined by the bank.' }), ...extra,
    }
    this.payments.set(payment.id, payment)
    return payment
  }
}

let ctx: TestContext
const razorpay = new FakeRazorpay()

beforeAll(async () => {
  ctx = await startApp([{ provide: RAZORPAY, useValue: razorpay }])
})
beforeEach(async () => {
  razorpay.reset()
  await resetState(ctx)
})
afterAll(() => stopApp(ctx))

const DAY = addDays(localDate(new Date(), 'Asia/Kolkata'), 7)

function phone(token?: string) {
  const call = (method: 'get' | 'post' | 'patch', url: string) => {
    const test = request(ctx.app.getHttpServer())[method](url)
    return token ? test.set('Authorization', `Bearer ${token}`) : test
  }
  return { get: (url: string) => call('get', url), post: (url: string) => call('post', url), patch: (url: string) => call('patch', url) }
}

async function signUp(mobile = '9876543210', fullName = 'Asha Rao') {
  const verified = await phone().post('/v1/patient/auth/phone').send({ idToken: phoneProof(mobile), deviceName: 'Test phone' }).expect(200)
  const res = await phone().post('/v1/patient/auth/register').send({ registrationToken: verified.body.data.registrationToken, fullName, email: `p${mobile}@example.com`, password: 'Patient#2026' }).expect(201)
  const token = res.body.data.token as string
  await phone(token).patch('/v1/patient/me').send({ dateOfBirth: '1990-04-12', gender: 'female', pinCode: '500084' }).expect(200)
  return token
}

// One therapist, 09:00–10:00 daily, and a service at ₹1,000 + 18% GST = ₹1,180.
async function clinic({ connect = true, email = 'owner@aura.test' } = {}) {
  const owner = await createOwner(ctx, email)
  const staff = {
    get: (url: string) => owner.browser.get(url).set('X-Org-Id', owner.orgId),
    post: (url: string) => owner.browser.post(url).set('X-Org-Id', owner.orgId),
    put: (url: string) => owner.browser.put(url).set('X-Org-Id', owner.orgId),
    delete: (url: string) => owner.browser.delete(url).set('X-Org-Id', owner.orgId),
  }
  const branchId = (await staff.get('/v1/branches').expect(200)).body.data[0].id as string
  await ctx.prisma.branch.update({ where: { id: branchId }, data: { listedInPatientApp: true } })
  const me = await ctx.prisma.membership.findFirstOrThrow({ where: { orgId: owner.orgId } })
  const therapist = (await staff.post('/v1/practitioners').send({ membershipId: me.id, displayName: 'Dr. Mehta', specialty: 'Physiotherapy', department: 'Physiotherapy', slotMinutes: 30, onlineBooking: true }).expect(201)).body.data.id as string
  await staff.put(`/v1/practitioners/${therapist}/availability`).send({ windows: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ branchId, weekday, start: '09:00', end: '10:00' })) }).expect(200)
  const service = { code: 'PHY', name: 'Physiotherapy session', category: 'Consultation', department: 'Physiotherapy', status: 'active', price: 1000, taxTreatment: 'taxable', taxConfig: 'Standard rate 18% — Taxable', prices: [{ branchId, price: 1000 }], patientBookable: true }
  const serviceId = (await staff.post('/v1/billing/services').send(service).expect(201)).body.data.id as string

  const settings = (extra: object = {}) => ({ keyId: KEY_ID, keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET, enabled: true, version: 0, ...extra })
  let webhookPath = ''
  if (connect) {
    const saved = await staff.put('/v1/payment-gateway').send(settings()).expect(200)
    expect(saved.body.data).toMatchObject({ status: 'connected', enabled: true, live: false })
    webhookPath = new URL(saved.body.data.webhookUrl).pathname
  }
  const book = (token: string, payment: 'online' | 'clinic' | null = 'online', time = '09:00') => phone(token).post('/v1/patient/appointments').send({ branchId, serviceId, date: DAY, time, ...(payment && { payment }) })
  return { ...owner, staff, branchId, serviceId, therapist, settings, book, webhookPath, service }
}

type Clinic = Awaited<ReturnType<typeof clinic>>

const sign = (secret: string, value: string) => createHmac('sha256', secret).update(value).digest('hex')

// Delivers a webhook the way Razorpay does.
function deliver(path: string, event: string, entities: { payment?: RazorpayPayment; refund?: RazorpayRefund }, { id = `evt_${event}_${entities.refund?.id ?? entities.payment?.id}`, secret = WEBHOOK_SECRET } = {}) {
  const body = JSON.stringify({ entity: 'event', event, payload: Object.fromEntries(Object.entries(entities).map(([name, entity]) => [name, { entity }])) })
  return request(ctx.app.getHttpServer()).post(path).set('Content-Type', 'application/json').set('X-Razorpay-Signature', sign(secret, body)).set('x-razorpay-event-id', id).send(body)
}

const confirmFromApp = (token: string, id: string, payment: RazorpayPayment, orderId = payment.order_id!) =>
  phone(token).post(`/v1/patient/payments/${id}/verify`).send({ razorpayPaymentId: payment.id, signature: sign(KEY_SECRET, `${orderId}|${payment.id}`) })

async function held(place: Clinic, token: string, time = '09:00') {
  const visit = (await place.book(token, 'online', time).expect(201)).body.data
  const payment = (await phone(token).get(`/v1/patient/payments/${visit.payment.id}`).expect(200)).body.data
  return { visit, id: payment.id as string, orderId: payment.checkout.orderId as string, payment }
}

// Books and pays. Returns the ids the refund tests need.
async function paidVisit(place: Clinic, token: string, time = '09:00') {
  const hold = await held(place, token, time)
  const payment = razorpay.attempt(hold.orderId)
  await confirmFromApp(token, hold.id, payment).expect(200)
  return { ...hold, razorpayPayment: payment }
}

const visitOf = async (token: string, id: string) => (await phone(token).get(`/v1/patient/appointments/${id}`).expect(200)).body.data
const work = (minutes: number) => ctx.app.get(ReconcileWorker).runOnce(new Date(Date.now() + minutes * MINUTE))
const ledger = () => ctx.prisma.payment.findMany()

async function liveDuring(run: () => Promise<unknown>) {
  const seen: LiveEvent[] = []
  const subscription = ctx.app.get(LiveService).stream().subscribe((event) => seen.push(event))
  await run()
  subscription.unsubscribe()
  return seen
}

describe('connecting Razorpay', () => {
  it('stores the secrets encrypted and never returns them', async () => {
    const { staff, settings } = await clinic()
    const res = await staff.get('/v1/payment-gateway').expect(200)
    expect(res.body.data).toMatchObject({ keyId: KEY_ID, saved: { keySecret: true, webhookSecret: true }, liveAllowed: false })
    expect(JSON.stringify(res.body)).not.toContain(KEY_SECRET)
    expect(JSON.stringify(res.body)).not.toContain(WEBHOOK_SECRET)
    const row = await ctx.prisma.paymentGateway.findFirstOrThrow()
    expect(row.secret).not.toContain(KEY_SECRET)
    // Blank secrets keep the saved ones; an old version is refused.
    await staff.put('/v1/payment-gateway').send(settings({ keySecret: '', webhookSecret: '', version: 1 })).expect(200)
    expect((await staff.put('/v1/payment-gateway').send(settings({ version: 1 })).expect(409)).body.error.code).toBe('GATEWAY_CHANGED')
  })

  it('refuses live keys, keeps wrong keys switched off and needs a webhook secret', async () => {
    const { staff, settings } = await clinic({ connect: false })
    expect((await staff.put('/v1/payment-gateway').send(settings({ keyId: 'rzp_live_AbCdEf123456' })).expect(422)).body.error.code).toBe('LIVE_MODE_OFF')
    expect((await staff.put('/v1/payment-gateway').send(settings({ webhookSecret: '' })).expect(422)).body.error.code).toBe('WEBHOOK_SECRET_REQUIRED')
    const wrong = await staff.put('/v1/payment-gateway').send(settings({ keySecret: 'not-the-secret' })).expect(200)
    expect(wrong.body.data).toMatchObject({ status: 'error', enabled: false, lastError: 'Authentication failed' })
  })

  it('cannot be disconnected while a payment is open', async () => {
    const place = await clinic()
    await held(place, await signUp())
    expect((await place.staff.delete('/v1/payment-gateway?version=1').expect(409)).body.error.code).toBe('PAYMENTS_PENDING')
  })
})

describe('booking', () => {
  it('still books at once when paying at the clinic, and records no online transaction', async () => {
    const place = await clinic()
    const token = await signUp()
    const visit = (await place.book(token, null).expect(201)).body.data
    expect(visit).toMatchObject({ status: 'confirmed', payment: null })
    expect(await ctx.prisma.onlinePayment.count()).toBe(0)
    expect((await place.staff.get('/v1/online-payments/summary').expect(200)).body.data).toMatchObject({ total: 0, collected: 0 })
  })

  it('offers online payment only where the clinic has connected it', async () => {
    const place = await clinic({ connect: false })
    const token = await signUp()
    expect((await phone(token).get(`/v1/patient/clinics/${place.branchId}`).expect(200)).body.data).toMatchObject({ onlinePayment: false, services: [{ fee: 1000, tax: 180, total: 1180 }] })
    expect((await place.book(token).expect(422)).body.error.code).toBe('ONLINE_PAYMENT_UNAVAILABLE')
    expect(await ctx.prisma.appointment.count()).toBe(0)
  })

  it('holds the slot, creates the order from the clinic’s price and tells nobody it is booked', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, orderId, payment } = await held(place, token)
    expect(visit).toMatchObject({ status: 'pending', canReschedule: false, canCancel: true, payment: { status: 'pending', amount: 1180 } })
    expect(payment.checkout).toMatchObject({ keyId: KEY_ID, amount: 118000, currency: 'INR' })
    expect(razorpay.orders.get(orderId)).toMatchObject({ amount: 118000, currency: 'INR' })
    expect(JSON.stringify(payment)).not.toContain(KEY_SECRET)
    expect(await ctx.prisma.notification.count()).toBe(0)
    // The time is taken for everyone else.
    const other = await signUp('9812345678', 'Ravi Kumar')
    expect((await place.book(other).expect(409)).body.error.code).toBe('SLOT_TAKEN')
  })

  it('returns to the open payment instead of starting a second booking', async () => {
    const place = await clinic()
    const token = await signUp()
    const { id } = await held(place, token)
    const again = await place.book(token).expect(409)
    // Its own hold makes the time unavailable to it too; another time that day meets the duplicate check.
    expect(['SLOT_TAKEN', 'PAYMENT_IN_PROGRESS']).toContain(again.body.error.code)
    const later = await place.book(token, 'online', '09:30').expect(409)
    expect(later.body.error).toMatchObject({ code: 'PAYMENT_IN_PROGRESS', details: [{ field: 'paymentId', issue: id }] })
    expect(await ctx.prisma.onlinePayment.count()).toBe(1)
  })

  it('gives the slot back when Razorpay cannot create the order', async () => {
    const place = await clinic()
    const token = await signUp()
    razorpay.down = true
    expect((await place.book(token).expect(503)).body.error.code).toBe('PAYMENT_NOT_STARTED')
    razorpay.down = false
    await place.book(token).expect(201)
    expect(await ctx.prisma.appointment.count({ where: { status: 'cancelled' } })).toBe(1)
  })
})

describe('paying', () => {
  it('confirms the booking, records the receipt and shows it to the clinic at once', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, id, orderId } = await held(place, token)
    const attempt = razorpay.attempt(orderId)
    const live = await liveDuring(async () => {
      const res = await confirmFromApp(token, id, attempt).expect(200)
      expect(res.body.data).toMatchObject({ status: 'paid', processing: false, checkout: null, amount: 1180, tax: 180, method: 'card', methodDetail: 'Visa •••• 1007', razorpayPaymentId: attempt.id, receiptNumber: expect.stringMatching(/^REC-/) })
    })
    expect(live.map((event) => event.topic)).toEqual(expect.arrayContaining(['payments', 'appointments', 'notifications']))
    expect(await visitOf(token, visit.id)).toMatchObject({ status: 'confirmed', payment: { status: 'paid' } })

    const [entry] = await ledger()
    expect(entry).toMatchObject({ channel: 'Gateway', txnReference: attempt.id, recordedById: null, purpose: 'advance' })
    expect(entry!.narration).toContain('TEST MODE')
    const { items } = { items: (await place.staff.get('/v1/online-payments').expect(200)).body.data }
    expect(items).toMatchObject([{ status: 'paid', amount: 1180, razorpayOrderId: orderId, razorpayPaymentId: attempt.id, patient: { fullName: 'Asha Rao' }, booking: { reference: visit.reference }, therapist: { name: 'Dr. Mehta' }, branch: { id: place.branchId }, refundState: 'none' }])
    // The billing ledger still opens with an entry no member of staff recorded.
    expect((await place.staff.get('/v1/billing/ledger').expect(200)).body.data.payments[0].recordedBy).toBe('Razorpay')
    const kinds = (await ctx.prisma.notification.findMany({ where: { accountId: { not: null } } })).map((notice) => notice.kind).sort()
    expect(kinds).toEqual(['appointment_booked', 'payment_received'])
  })

  it('rejects a signature that is wrong or belongs to another order', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, id, orderId } = await held(place, token)
    const attempt = razorpay.attempt(orderId, 'authorized')
    const forged = await phone(token).post(`/v1/patient/payments/${id}/verify`).send({ razorpayPaymentId: attempt.id, signature: 'a'.repeat(64) }).expect(400)
    expect(forged.body.error.code).toBe('SIGNATURE_INVALID')
    await confirmFromApp(token, id, attempt, 'order_someone_elses').expect(400)
    expect((await visitOf(token, visit.id)).status).toBe('pending')
    expect(await ledger()).toHaveLength(0)
    expect(await ctx.prisma.onlinePaymentEvent.count({ where: { action: 'signature_rejected' } })).toBe(2)
  })

  it('does not confirm a correctly signed payment for less than the price', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, id, orderId } = await held(place, token)
    const short = razorpay.attempt(orderId, 'captured', { amount: 100 })
    expect((await confirmFromApp(token, id, short).expect(200)).body.data.status).toBe('pending')
    expect((await visitOf(token, visit.id)).status).toBe('pending')
  })

  it('keeps a declined payment open for another try, then takes the one that works', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, id, orderId } = await held(place, token)
    const declined = razorpay.attempt(orderId, 'failed', { created_at: Math.floor(Date.now() / 1000) - 60 })
    const failed = (await phone(token).post(`/v1/patient/payments/${id}/sync`).expect(200)).body.data
    expect(failed).toMatchObject({ status: 'failed', error: 'Your payment was declined by the bank.', checkout: { orderId } })
    await phone(token).post(`/v1/patient/payments/${id}/sync`).expect(200)
    expect(await ctx.prisma.onlinePaymentEvent.count({ where: { action: 'attempt_failed' } })).toBe(1)

    await confirmFromApp(token, id, razorpay.attempt(orderId)).expect(200)
    // Late news of the declined attempt changes nothing.
    await deliver(place.webhookPath, 'payment.failed', { payment: declined }).expect(200)
    expect((await phone(token).get(`/v1/patient/payments/${id}`).expect(200)).body.data).toMatchObject({ status: 'paid', error: null })
    expect((await visitOf(token, visit.id)).status).toBe('confirmed')
  })

  it('leaves a closed checkout payable, and frees the slot when the patient gives up', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, id } = await held(place, token)
    expect((await phone(token).post(`/v1/patient/payments/${id}/sync`).expect(200)).body.data).toMatchObject({ status: 'pending', processing: false, checkout: expect.any(Object) })
    expect((await phone(token).post(`/v1/patient/payments/${id}/cancel`).expect(200)).body.data).toMatchObject({ status: 'cancelled', checkout: null })
    expect((await visitOf(token, visit.id)).status).toBe('cancelled')
    await place.book(token).expect(201)
  })

  it('shows a payment the bank is still deciding on, and will not cancel it', async () => {
    const place = await clinic()
    const token = await signUp()
    const { id, orderId } = await held(place, token)
    const attempt = razorpay.attempt(orderId, 'authorized')
    expect((await confirmFromApp(token, id, attempt).expect(200)).body.data).toMatchObject({ status: 'pending', processing: true })
    expect((await phone(token).post(`/v1/patient/payments/${id}/cancel`).expect(409)).body.error.code).toBe('PAYMENT_PROCESSING')
    attempt.status = 'captured'
    attempt.captured = true
    await work(5)
    expect((await phone(token).get(`/v1/patient/payments/${id}`).expect(200)).body.data.status).toBe('paid')
  })

  it('is private to the account that paid', async () => {
    const place = await clinic()
    const { id } = await paidVisit(place, await signUp())
    const stranger = await signUp('9812345678', 'Ravi Kumar')
    await phone(stranger).get(`/v1/patient/payments/${id}`).expect(404)
    await phone(stranger).post(`/v1/patient/payments/${id}/sync`).expect(404)
    expect((await phone(stranger).get('/v1/patient/payments').expect(200)).body.data).toEqual([])
  })
})

describe('when the app never reports back', () => {
  it('finishes from the webhook, once, however often it is delivered', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, id, orderId } = await held(place, token)
    const payment = razorpay.attempt(orderId)
    await deliver(place.webhookPath, 'payment.captured', { payment }, { secret: 'wrong' }).expect(401)
    expect((await visitOf(token, visit.id)).status).toBe('pending')

    await Promise.all([1, 2, 3].map(() => deliver(place.webhookPath, 'payment.captured', { payment }).expect(200)))
    expect((await deliver(place.webhookPath, 'payment.captured', { payment }).expect(200)).body.data.duplicate).toBe(true)
    // A different event about the same payment, and the app at last.
    await deliver(place.webhookPath, 'order.paid', { payment }).expect(200)
    await confirmFromApp(token, id, payment).expect(200)

    expect(await ledger()).toHaveLength(1)
    expect((await visitOf(token, visit.id)).status).toBe('confirmed')
    expect((await place.staff.get('/v1/online-payments/summary').expect(200)).body.data).toMatchObject({ total: 1, paid: 1, collected: 1180, branches: [{ id: place.branchId, count: 1, collected: 1180 }] })
  })

  it('records one payment when the app and the webhook arrive together', async () => {
    const place = await clinic()
    const token = await signUp()
    const { id, orderId } = await held(place, token)
    const payment = razorpay.attempt(orderId)
    await Promise.all([confirmFromApp(token, id, payment).expect(200), deliver(place.webhookPath, 'payment.captured', { payment }).expect(200), deliver(place.webhookPath, 'order.paid', { payment }).expect(200), work(3)])
    expect(await ledger()).toHaveLength(1)
    expect(await ctx.prisma.onlinePaymentEvent.count({ where: { action: 'paid' } })).toBe(1)
  })

  it('finishes from the check with Razorpay when the app was killed and no webhook came', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, orderId } = await held(place, token)
    razorpay.attempt(orderId)
    await work(3)
    expect((await visitOf(token, visit.id)).status).toBe('confirmed')
  })

  it('confirms later when Razorpay cannot be reached right after paying', async () => {
    const place = await clinic()
    const token = await signUp()
    const { id, orderId } = await held(place, token)
    const payment = razorpay.attempt(orderId)
    razorpay.down = true
    expect((await confirmFromApp(token, id, payment).expect(200)).body.data).toMatchObject({ status: 'pending', processing: true })
    expect((await phone(token).post(`/v1/patient/payments/${id}/sync`).expect(422)).body.error.code).toBe('PAYMENT_STATUS_UNKNOWN')
    razorpay.down = false
    await work(1)
    expect((await phone(token).get(`/v1/patient/payments/${id}`).expect(200)).body.data.status).toBe('paid')
  })

  it('releases an unpaid slot when its time is up, but not while the bank is deciding', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, orderId } = await held(place, token)
    await work(10)
    expect((await visitOf(token, visit.id)).status).toBe('pending')
    const attempt = razorpay.attempt(orderId, 'authorized')
    await work(16)
    expect((await visitOf(token, visit.id)).status).toBe('pending')
    attempt.status = 'failed'
    await work(28)
    expect(await visitOf(token, visit.id)).toMatchObject({ status: 'cancelled', cancelReason: 'Online payment not completed in time', payment: { status: 'failed' } })
    await place.book(token).expect(201)
  })

  it('gives the visit back when the money arrives after the slot was released', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, orderId } = await held(place, token)
    await work(16)
    expect((await visitOf(token, visit.id)).status).toBe('cancelled')
    await deliver(place.webhookPath, 'payment.captured', { payment: razorpay.attempt(orderId) }).expect(200)
    expect(await visitOf(token, visit.id)).toMatchObject({ status: 'confirmed', cancelReason: null })
  })

  it('keeps the money and asks the clinic to decide when the slot has gone to someone else', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, orderId } = await held(place, token)
    await work(16)
    await place.book(await signUp('9812345678', 'Ravi Kumar'), 'clinic').expect(201)
    await deliver(place.webhookPath, 'payment.captured', { payment: razorpay.attempt(orderId) }).expect(200)
    expect(await visitOf(token, visit.id)).toMatchObject({ status: 'cancelled', payment: { status: 'paid' } })
    expect((await place.staff.get('/v1/online-payments?refund=review').expect(200)).body.data).toHaveLength(1)
    expect((await place.staff.get('/v1/notifications').expect(200)).body.data.map((notice: { kind: string }) => notice.kind)).toContain('payment_unplaced')
  })

  it('ignores payments that belong to other sales on the account', async () => {
    const place = await clinic()
    const payment = { id: 'pay_other0000001', order_id: 'order_other', amount: 500, currency: 'INR', status: 'captured' as const, captured: true, created_at: 1 }
    await deliver(place.webhookPath, 'payment.captured', { payment }).expect(200)
    expect(await ledger()).toHaveLength(0)
  })
})

describe('refunds', () => {
  const refund = (place: Clinic, id: string, amount: number, alreadyRefunded = 0) => place.staff.post(`/v1/online-payments/${id}/refunds`).send({ amount, reason: 'Service cancelled', notes: '', alreadyRefunded })

  it('returns part, then the rest, and never more than was paid', async () => {
    const place = await clinic()
    const token = await signUp()
    const { id } = await paidVisit(place, token)
    const first = (await refund(place, id, 180).expect(201)).body.data
    expect(first).toMatchObject({ refundState: 'partial', refundedAmount: 180, refundable: 1000, refunds: [{ status: 'processed', amount: 180, requestedBy: 'Siddharth Verma' }] })
    // A second click with what the first screen showed.
    expect((await refund(place, id, 180).expect(409)).body.error.code).toBe('REFUNDS_CHANGED')
    expect((await refund(place, id, 1000.01, 180).expect(422)).body.error.code).toBe('REFUND_EXCEEDS_ELIGIBLE')
    const second = (await refund(place, id, 1000, 180).expect(201)).body.data
    expect(second).toMatchObject({ refundState: 'full', refundedAmount: 1180, refundable: 0 })
    expect((await place.staff.get('/v1/online-payments/summary').expect(200)).body.data).toMatchObject({ collected: 1180, refunded: 1180, net: 0 })
    expect(await ctx.prisma.refund.count({ where: { status: 'processed' } })).toBe(2)
    expect((await phone(token).get(`/v1/patient/payments/${id}`).expect(200)).body.data).toMatchObject({ refundState: 'full', refunds: [{ amount: 180 }, { amount: 1000 }] })
    const history = second.events.map((event: { action: string }) => event.action)
    expect(history).toEqual(['created', 'paid', 'refund_requested', 'refund_processed', 'refund_requested', 'refund_processed'])
  })

  it('counts a refund only when Razorpay reports it processed', async () => {
    const place = await clinic()
    const { id } = await paidVisit(place, await signUp())
    razorpay.refundStatus = 'pending'
    expect((await refund(place, id, 500).expect(201)).body.data).toMatchObject({ refundState: 'none', refundedAmount: 0, refundPending: 500, refundable: 680 })
    const sent = { ...[...razorpay.refunds.values()][0]!, status: 'processed' as const }
    await Promise.all([1, 2].map(() => deliver(place.webhookPath, 'refund.processed', { refund: sent }).expect(200)))
    await deliver(place.webhookPath, 'refund.created', { refund: { ...sent, status: 'pending' } }).expect(200)
    expect((await place.staff.get(`/v1/online-payments/${id}`).expect(200)).body.data).toMatchObject({ refundState: 'partial', refundedAmount: 500, refundPending: 0 })
  })

  it('does not send a refund twice when the answer to the first was lost', async () => {
    const place = await clinic()
    const { id } = await paidVisit(place, await signUp())
    razorpay.loseRefundAnswer = true
    expect((await refund(place, id, 500).expect(201)).body.data.refunds).toMatchObject([{ status: 'requested' }])
    razorpay.loseRefundAnswer = false
    await work(5)
    expect(razorpay.refunds.size).toBe(1)
    expect((await place.staff.get(`/v1/online-payments/${id}`).expect(200)).body.data).toMatchObject({ refundState: 'partial', refundedAmount: 500 })
  })

  it('frees the amount again when Razorpay refuses', async () => {
    const place = await clinic()
    const { id } = await paidVisit(place, await signUp())
    razorpay.rejectRefund = 'Your account does not have enough balance to carry out the refund operation.'
    expect((await refund(place, id, 1180).expect(201)).body.data).toMatchObject({ refundState: 'none', refundable: 1180, refunds: [{ status: 'failed', error: expect.stringContaining('enough balance') }] })
    razorpay.rejectRefund = null
    expect((await refund(place, id, 1180).expect(201)).body.data.refundState).toBe('full')
  })

  it('records refunds made in the Razorpay dashboard, and stops staff closing online refunds by hand', async () => {
    const place = await clinic()
    const { id, razorpayPayment } = await paidVisit(place, await signUp())
    await deliver(place.webhookPath, 'refund.processed', { refund: razorpay.refund(razorpayPayment.id, 118000) }).expect(200)
    expect((await place.staff.get(`/v1/online-payments/${id}`).expect(200)).body.data).toMatchObject({ refundState: 'full', refunds: [{ requestedBy: null, reason: 'Refunded in Razorpay' }] })

    const second = await paidVisit(place, await signUp('9812345678', 'Ravi Kumar'), '09:30')
    razorpay.refundStatus = 'pending'
    await refund(place, second.id, 100).expect(201)
    const open = await ctx.prisma.refund.findFirstOrThrow({ where: { status: 'approved' } })
    expect((await place.staff.post(`/v1/billing/refunds/${open.id}/process`).send({ outcomeReference: 'BY-HAND', note: '', version: open.version }).expect(409)).body.error.code).toBe('REFUND_ONLINE')
  })

  it('reopens an invoice the refunded money had paid', async () => {
    const place = await clinic()
    const { id } = await paidVisit(place, await signUp())
    const [payment] = await ledger()
    const today = localDate(new Date(), 'Asia/Kolkata')
    const invoice = { patientId: payment!.patientId, payer: 'Patient Direct (Self)', model: 'Pay-as-you-go', invoiceDate: today, dueDate: today, items: [{ serviceId: place.serviceId, quantity: 1 }] }
    const invoiceId = (await place.staff.post('/v1/billing/invoices').send(invoice).expect(201)).body.data.id as string
    const applied = async () => Number((await ctx.prisma.paymentAllocation.aggregate({ where: { invoiceId }, _sum: { amount: true } }))._sum.amount ?? 0)
    if ((await applied()) === 0) await place.staff.post(`/v1/billing/payments/${payment!.id}/allocations`).send({ invoiceId, amount: 1180 }).expect(201)
    expect(await applied()).toBe(1180)
    await refund(place, id, 1180).expect(201)
    expect(await applied()).toBe(0)
  })
})

describe('who may do what', () => {
  it('keeps patients cancelling a paid visit from silently losing the money', async () => {
    const place = await clinic()
    const token = await signUp()
    const { visit, id } = await paidVisit(place, token)
    await phone(token).post(`/v1/patient/appointments/${visit.id}/cancel`).send({ reason: 'Feeling better' }).expect(200)
    expect((await place.staff.get(`/v1/online-payments/${id}`).expect(200)).body.data).toMatchObject({ status: 'paid', needsReview: true })
    expect((await place.staff.get('/v1/online-payments/summary').expect(200)).body.data.needsReview).toBe(1)
    expect((await place.staff.get('/v1/notifications').expect(200)).body.data.map((notice: { kind: string }) => notice.kind)).toContain('paid_visit_cancelled')
  })

  it('needs accounting.payments to read and accounting.settlements to refund', async () => {
    const place = await clinic()
    const { id } = await paidVisit(place, await signUp())
    const permissionsOf = (permissions: string[]) => ctx.prisma.$transaction(async (tx) => {
      const role = await tx.membershipRole.findFirstOrThrow({ where: { membership: { orgId: place.orgId } } })
      await tx.rolePermission.deleteMany({ where: { roleId: role.roleId } })
      await tx.rolePermission.createMany({ data: permissions.map((permission) => ({ roleId: role.roleId, permission })) })
    })
    await permissionsOf(['accounting.payments'])
    await place.staff.get(`/v1/online-payments/${id}`).expect(200)
    await place.staff.post(`/v1/online-payments/${id}/refunds`).send({ amount: 100, reason: 'Service cancelled', alreadyRefunded: 0 }).expect(403)
    await place.staff.get('/v1/payment-gateway').expect(403)
    await permissionsOf(['bookings.view'])
    await place.staff.get('/v1/online-payments').expect(403)
    await place.staff.get('/v1/online-payments/export').expect(403)
  })

  it('never shows one clinic another clinic’s transactions', async () => {
    const place = await clinic()
    const { id } = await paidVisit(place, await signUp())
    const other = await clinic({ email: 'owner@other.test' })
    await other.staff.get(`/v1/online-payments/${id}`).expect(404)
    await other.staff.post(`/v1/online-payments/${id}/refunds`).send({ amount: 100, reason: 'Service cancelled', alreadyRefunded: 0 }).expect(404)
    expect((await other.staff.get('/v1/online-payments').expect(200)).body.data).toEqual([])
  })
})

describe('finding transactions', () => {
  it('searches, filters, sorts and exports the same rows', async () => {
    const place = await clinic()
    const asha = await signUp()
    const ravi = await signUp('9812345678', 'Ravi Kumar')
    const first = await paidVisit(place, asha)
    const second = await held(place, ravi, '09:30')
    const find = async (query: string) => (await place.staff.get(`/v1/online-payments?${query}`).expect(200)).body.data.map((row: { id: string }) => row.id)

    expect(await find('')).toEqual([second.id, first.id])
    expect(await find('order=asc')).toEqual([first.id, second.id])
    for (const query of ['ravi', second.payment.reference, second.visit.reference, second.orderId]) expect(await find(`query=${query}`)).toEqual([second.id])
    expect(await find(`query=${first.razorpayPayment.id}`)).toEqual([first.id])
    expect(await find('status=paid')).toEqual([first.id])
    expect(await find('method=card')).toEqual([first.id])
    expect(await find('method=upi')).toEqual([])
    expect(await find(`branchId=${place.branchId}&sort=amount`)).toHaveLength(2)
    expect(await find('mode=live')).toEqual([])
    const today = localDate(new Date(), 'Asia/Kolkata')
    expect(await find(`from=${today}&to=${today}`)).toHaveLength(2)
    expect(await find(`to=${addDays(today, -1)}`)).toEqual([])
    await place.staff.get(`/v1/online-payments?from=${today}&to=${addDays(today, -1)}`).expect(400)
    expect((await place.staff.get('/v1/online-payments/export?status=paid').expect(200)).body.data).toHaveLength(1)
  })
})
