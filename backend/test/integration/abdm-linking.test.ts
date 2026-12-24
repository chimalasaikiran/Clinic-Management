import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AbdmWorker } from '../../src/modules/abdm/abdm.worker'
import { ABDM_FETCH, AbdmFetch, AbdmGateway } from '../../src/modules/abdm/gateway.client'
import { AbdmHipLinkingService } from '../../src/modules/abdm/hip-linking.service'
import { ChannelProvider, MESSAGING_TRANSPORT, OutgoingMessage, ProviderError } from '../../src/modules/messaging/providers'
import { localDate } from '../../src/modules/scheduling/clinic-time'
import { Browser, createOwner, resetState, startApp, stopApp, TestContext } from './helpers'

// A stand-in for the ABDM gateway: the session, then scripted answers per path. Every call is recorded with its headers.
type Call = { path: string; headers: Record<string, string>; body: Record<string, any> | null }
const abdm = { script: {} as Record<string, number[]>, calls: [] as Call[] }
const fakeFetch: AbdmFetch = async (input, init) => {
  const url = new URL(String(input))
  abdm.calls.push({ path: url.pathname, headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null })
  if (url.pathname === '/api/hiecm/gateway/v3/sessions') return new Response(JSON.stringify({ accessToken: 'sandbox-token', expiresIn: 1200 }), { status: 202 })
  const status = abdm.script[url.pathname]?.shift() ?? 202
  return new Response(status === 202 ? null : JSON.stringify({ error: { code: 'ABDM-1092', message: 'Duplicate Link token request' } }), { status })
}
const callsTo = (path: string) => abdm.calls.filter((call) => call.path === path)
const lastCall = (path: string) => callsTo(path).at(-1)!

// Stands in for MSG91: records what would be sent.
class FakeSms implements ChannelProvider {
  sent: OutgoingMessage[] = []
  next: ProviderError | null = null
  async verify() {
    return 'MSG91 auth key saved'
  }
  async send(_config: Record<string, string>, _secrets: Record<string, string>, message: OutgoingMessage) {
    if (this.next) {
      const error = this.next
      this.next = null
      throw error
    }
    this.sent.push(message)
    return { providerMessageId: `msg91.${this.sent.length}` }
  }
}
const sms = new FakeSms()

const ABDM_ENV = { ABDM_CLIENT_ID: 'SBX_TEST_CLIENT', ABDM_CLIENT_SECRET: 'sandbox-secret', ABDM_SECRET_KEY: Buffer.alloc(32, 5).toString('base64'), ABDM_WORKER: 'false' }
const FACILITY = 'IN2810014366'
const TEMPLATE = '1107161234567890999'
// Sandbox test identity values only: never a real person.
const ABHA_NUMBER = '91-1234-5678-9012'
const ABHA_ADDRESS = 'ananya.sharma92@sbx'
const PATHS = {
  token: '/api/hiecm/v3/token/generate-token',
  link: '/api/hiecm/hip/v3/link/carecontext',
  notify: '/api/hiecm/hip/v3/link/context/notify',
  sms: '/api/hiecm/hip/v3/link/patient/links/sms/notify2',
  onDiscover: '/api/hiecm/user-initiated-linking/v3/patient/care-context/on-discover',
  onInit: '/api/hiecm/user-initiated-linking/v3/link/care-context/on-init',
  onConfirm: '/api/hiecm/user-initiated-linking/v3/link/care-context/on-confirm',
}

let ctx: TestContext
let worker: AbdmWorker
let linking: AbdmHipLinkingService

beforeAll(async () => {
  ctx = await startApp([{ provide: ABDM_FETCH, useValue: fakeFetch }, { provide: MESSAGING_TRANSPORT, useValue: { whatsapp: new FakeSms(), sms, email: new FakeSms() } }], ABDM_ENV)
  worker = ctx.app.get(AbdmWorker)
  linking = ctx.app.get(AbdmHipLinkingService)
})
afterAll(async () => {
  await stopApp(ctx)
})
beforeEach(async () => {
  await resetState(ctx)
  abdm.script = {}
  abdm.calls.length = 0
  sms.sent.length = 0
  ctx.app.get(AbdmGateway).invalidate()
})

const HBA1C = { code: 'LAB-HBA1C-01', name: 'Glycated Hemoglobin (HbA1c)', category: 'Laboratory', loinc: '4548-4', destination: 'In-house laboratory', priority: 'Routine (Outpatient OPD)' }
const NAPROXEN = { medicineCode: 'naproxen', name: 'Naproxen Sodium', strength: '250 mg', form: 'Tablet', route: 'Oral', drugClass: 'nsaid', dose: 1, frequency: 'Twice daily (1-0-1)', frequencyPerDay: 2, food: 'After food', durationDays: 5, indication: 'Low back pain' }

async function clinic(email = 'owner@aura.test') {
  const { browser, orgId } = await createOwner(ctx, email)
  const as = (b: Browser) => ({
    get: (url: string) => b.get(url).set('X-Org-Id', orgId),
    post: (url: string) => b.post(url).set('X-Org-Id', orgId),
    patch: (url: string) => b.patch(url).set('X-Org-Id', orgId),
    put: (url: string) => b.put(url).set('X-Org-Id', orgId),
  })
  const owner = as(browser)
  const branchId = (await owner.get('/v1/branches').expect(200)).body.data[0].id as string
  const membershipId = (await owner.get('/v1/practitioners/candidates').expect(200)).body.data[0].membershipId
  const practitioner = (await owner.post('/v1/practitioners').send({ membershipId, displayName: 'Dr. Rahul Mehta', credentials: 'MBBS, MD', specialty: 'Cardiology', department: 'Cardiology', slotMinutes: 30 }).expect(201)).body.data
  await owner.put(`/v1/practitioners/${practitioner.id}/availability`).send({ windows: Array.from({ length: 7 }, (_, weekday) => ({ branchId, weekday, start: '00:00', end: '24:00' })) }).expect(200)
  const patient = (await owner.post('/v1/patients').send({ title: 'Ms.', fullName: 'Ananya Sharma', mobile: '9845211029', pinCode: '500084', dateOfBirth: '1992-04-18', gender: 'female', homeBranchId: branchId }).expect(201)).body.data
  // The branch as the ABDM page saves it, with the MSG91 template for the linking code.
  await owner.put(`/v1/abdm/facilities/${branchId}`).send({ facilityId: FACILITY, hipEnabled: true, hiuEnabled: false, linkOtpTemplateRef: TEMPLATE }).expect(200)
  return { owner, orgId, branchId, practitioner, patient }
}
type Clinic = Awaited<ReturnType<typeof clinic>>

// A verified ABHA on the record, as phase B leaves it.
async function verifiedAbha(c: Clinic) {
  await ctx.prisma.patientAbhaLink.create({ data: { orgId: c.orgId, patientId: c.patient.id, abhaNumber: ABHA_NUMBER, abhaAddress: ABHA_ADDRESS, addresses: [ABHA_ADDRESS], kycVerified: true, source: 'abha_number' } })
}

async function consultation(c: Clinic, extras: { prescription?: boolean; order?: boolean } = {}) {
  const appointment = (await c.owner.post('/v1/appointments').send({ patientId: c.patient.id, practitionerId: c.practitioner.id, branchId: c.branchId, date: localDate(new Date(), 'Asia/Kolkata'), channel: 'walk_in', waitingQueue: true, arrivedNow: true, reason: 'Chest discomfort review' }).expect(201)).body.data
  const encounter = (await c.owner.post('/v1/encounters').send({ appointmentId: appointment.id }).expect(201)).body.data
  await c.owner.patch(`/v1/encounters/${encounter.id}`).send({ chiefComplaint: 'Exertional chest tightness', plan: 'ECG and review', version: encounter.version }).expect(200)
  await c.owner.post(`/v1/patients/${c.patient.id}/diagnoses`).send({ encounterId: encounter.id, icd: 'I20.9', name: 'Angina pectoris, unspecified', description: 'Exertional symptoms, stable pattern.' }).expect(201)
  if (extras.prescription) await c.owner.post(`/v1/patients/${c.patient.id}/prescriptions`).send({ encounterId: encounter.id, indication: 'Back pain', precautionAcknowledged: true, items: [NAPROXEN] }).expect(201)
  let orderId: string | null = null
  if (extras.order) {
    orderId = (await c.owner.post(`/v1/patients/${c.patient.id}/orders`).send({ encounterId: encounter.id, indication: 'Diabetes follow-up', items: [HBA1C] }).expect(201)).body.data.id
    await c.owner.post(`/v1/orders/${orderId}/collect`).send({ note: 'EDTA tube' }).expect(200)
  }
  await c.owner.post(`/v1/encounters/${encounter.id}/sign`).expect(200)
  return { ...(encounter as { id: string; reference: string }), orderId }
}

// ABDM posting to the bridge, then the worker storing and acting on it.
async function bridge(path: string, body: Record<string, unknown>, requestId = randomUUID()) {
  await ctx.browser().post(`/abdm${path}`).unset('Origin').set('Authorization', 'Bearer sandbox-issued-token').set('REQUEST-ID', requestId).set('TIMESTAMP', new Date().toISOString()).set('X-HIP-ID', FACILITY).send(body).expect(202)
  await worker.runOnce()
  return requestId
}
const requestIdOf = (call: Call) => call.headers['REQUEST-ID']!
const jwt = (exp: number) => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: ABHA_ADDRESS, exp })).toString('base64url')}.c2lnbmF0dXJl`

describe('HIP-initiated linking', () => {
  it('asks for a link token once, links each signed visit with it, and announces records added later', async () => {
    const c = await clinic()
    await verifiedAbha(c)
    const first = await consultation(c, { prescription: true })

    await linking.sweep()
    await worker.runOnce()
    const tokenCall = lastCall(PATHS.token)
    expect(tokenCall.headers['X-HIP-ID']).toBe(FACILITY)
    expect(tokenCall.body).toEqual({ abhaNumber: 91123456789012, abhaAddress: ABHA_ADDRESS, name: 'Ananya Sharma', gender: 'F', yearOfBirth: 1992 })
    // Waiting for the token: nothing is linked and nothing is asked twice.
    await linking.sweep()
    await worker.runOnce()
    expect(callsTo(PATHS.token)).toHaveLength(1)
    expect(callsTo(PATHS.link)).toHaveLength(0)

    const token = jwt(Math.floor(Date.now() / 1000) + 180 * 86_400)
    await bridge('/api/v3/hip/token/on-generate-token', { abhaAddress: ABHA_ADDRESS, linkToken: token, response: { requestId: requestIdOf(tokenCall) } })
    const stored = await ctx.prisma.abdmLinkToken.findFirstOrThrow({ where: { patientId: c.patient.id } })
    expect(stored).toMatchObject({ status: 'issued', facilityId: FACILITY, abhaAddress: ABHA_ADDRESS })
    expect(stored.token).not.toContain(token.split('.')[1])

    await linking.sweep()
    await worker.runOnce()
    const linkCall = lastCall(PATHS.link)
    expect(linkCall.headers['X-LINK-TOKEN']).toBe(token)
    expect(linkCall.body).toEqual({
      abhaNumber: 91123456789012,
      abhaAddress: ABHA_ADDRESS,
      patient: [
        { referenceNumber: c.patient.mrn, display: 'Ananya Sharma', hiType: 'OPConsultation', count: 1, careContexts: [{ referenceNumber: first.reference, display: expect.stringMatching(/Dr\. Rahul Mehta$/) }] },
        { referenceNumber: c.patient.mrn, display: 'Ananya Sharma', hiType: 'Prescription', count: 1, careContexts: [{ referenceNumber: first.reference, display: expect.any(String) }] },
      ],
    })
    await bridge('/api/v3/link/on_carecontext', { abhaAddress: ABHA_ADDRESS, status: 'Successfully Linked care context', response: { requestId: requestIdOf(linkCall) } })
    expect(await ctx.prisma.abdmCareContextLink.findFirstOrThrow({ where: { encounterId: first.id } })).toMatchObject({ status: 'linked', source: 'hip_initiated', hiTypes: ['OPConsultation', 'Prescription'] })

    // HIP_INTI_LINK_504: the second visit reuses the stored token; no new token is asked for.
    const second = await consultation(c, { order: true })
    await linking.sweep()
    await worker.runOnce()
    expect(callsTo(PATHS.token)).toHaveLength(1)
    const secondLink = lastCall(PATHS.link)
    expect(secondLink.headers['X-LINK-TOKEN']).toBe(token)
    expect(secondLink.body!.patient).toEqual([expect.objectContaining({ hiType: 'OPConsultation', count: 1, careContexts: [expect.objectContaining({ referenceNumber: second.reference })] })])
    await bridge('/api/v3/link/on_carecontext', { abhaAddress: ABHA_ADDRESS, status: 'Successfully Linked care context', response: { requestId: requestIdOf(secondLink) } })

    // The lab result is reviewed after the visit was signed and linked: ABDM is told the visit now holds a report.
    await c.owner.post(`/v1/orders/${second.orderId}/result`).send({ summary: 'HbA1c 6.1%', flag: 'normal' }).expect(200)
    await c.owner.post(`/v1/orders/${second.orderId}/review`).send({ outcome: 'normal', note: 'Within target.' }).expect(200)
    // Within 15 minutes of linking the visit is not compared again; a sweep after that is.
    await linking.sweep()
    await worker.runOnce()
    expect(callsTo(PATHS.notify)).toHaveLength(0)
    await linking.sweep(new Date(Date.now() + 16 * 60_000))
    await worker.runOnce()
    const notice = lastCall(PATHS.notify)
    expect(notice.headers['X-HIP-ID']).toBe(FACILITY)
    expect(notice.body!.notification).toMatchObject({ patient: { id: ABHA_ADDRESS }, careContext: { patientReference: c.patient.mrn, careContextReference: second.reference }, hiTypes: ['DiagnosticReport'], hip: { id: FACILITY } })
    await bridge('/api/v3/links/context/on-notify', { acknowledgement: { status: 'SUCCESS' }, response: { requestId: requestIdOf(notice) } })
    expect(await ctx.prisma.abdmCareContextLink.findFirstOrThrow({ where: { encounterId: second.id } })).toMatchObject({ hiTypes: ['OPConsultation', 'DiagnosticReport'], notifyHiTypes: [] })

    // Nothing new: the next sweeps send nothing more.
    await ctx.prisma.abdmCareContextLink.updateMany({ data: { checkedAt: null } })
    await linking.sweep()
    await worker.runOnce()
    expect(callsTo(PATHS.notify)).toHaveLength(1)
    expect(callsTo(PATHS.link)).toHaveLength(2)

    // What the admin screen reads: statuses, never the token.
    const status = (await c.owner.get(`/v1/abdm/patients/${c.patient.id}/links`).expect(200)).body.data
    expect(status.tokens).toEqual([expect.objectContaining({ status: 'issued', abhaAddress: ABHA_ADDRESS })])
    expect(JSON.stringify(status)).not.toContain(token)
    expect(status.links).toHaveLength(2)
  })

  it('keeps a refusal, does not ask again on its own, and lets a person retry after the duplicate window', async () => {
    const c = await clinic()
    await verifiedAbha(c)
    await consultation(c)
    await linking.sweep()
    await worker.runOnce()
    await bridge('/api/v3/hip/token/on-generate-token', { abhaAddress: ABHA_ADDRESS, error: { code: 'ABDM-9999', message: 'User not found' }, response: { requestId: requestIdOf(lastCall(PATHS.token)) } })
    expect(await ctx.prisma.abdmLinkToken.findFirstOrThrow({ where: { patientId: c.patient.id } })).toMatchObject({ status: 'refused', errorCode: 'ABDM-9999', token: null })

    await linking.sweep()
    await worker.runOnce()
    expect(callsTo(PATHS.token)).toHaveLength(1)

    expect((await c.owner.post(`/v1/abdm/patients/${c.patient.id}/links/retry`).expect(200)).body.data).toEqual({ retried: false, waitSeconds: 300 })
    await ctx.prisma.$executeRaw`update abdm_link_tokens set updated_at = now() - interval '10 minutes'`
    expect((await c.owner.post(`/v1/abdm/patients/${c.patient.id}/links/retry`).expect(200)).body.data).toEqual({ retried: true, waitSeconds: 0 })
    await linking.sweep()
    await worker.runOnce()
    expect(callsTo(PATHS.token)).toHaveLength(2)
  })

  it('records a token request ABDM refused outright, such as a duplicate', async () => {
    const c = await clinic()
    await verifiedAbha(c)
    await consultation(c)
    abdm.script[PATHS.token] = [400]
    await linking.sweep()
    await worker.runOnce()
    await linking.sweep()
    expect(await ctx.prisma.abdmLinkToken.findFirstOrThrow({ where: { patientId: c.patient.id } })).toMatchObject({ status: 'refused', errorCode: 'ABDM-1092' })
  })

  it('fetches a fresh token when ABDM calls the stored one invalid, and links again', async () => {
    const c = await clinic()
    await verifiedAbha(c)
    const visit = await consultation(c)
    await linking.sweep()
    await worker.runOnce()
    await bridge('/api/v3/hip/token/on-generate-token', { abhaAddress: ABHA_ADDRESS, linkToken: 'opaque-1', response: { requestId: requestIdOf(lastCall(PATHS.token)) } })
    await linking.sweep()
    await worker.runOnce()
    await bridge('/api/v3/link/on_carecontext', { abhaAddress: ABHA_ADDRESS, error: { code: 'ABDM-1026', message: 'Invalid link token' }, response: { requestId: requestIdOf(lastCall(PATHS.link)) } })
    expect(await ctx.prisma.abdmCareContextLink.count({ where: { encounterId: visit.id } })).toBe(0)

    await linking.sweep()
    await worker.runOnce()
    expect(callsTo(PATHS.token)).toHaveLength(2)
    await bridge('/api/v3/hip/token/on-generate-token', { abhaAddress: ABHA_ADDRESS, linkToken: 'opaque-2', response: { requestId: requestIdOf(lastCall(PATHS.token)) } })
    await linking.sweep()
    await worker.runOnce()
    expect(lastCall(PATHS.link).headers['X-LINK-TOKEN']).toBe('opaque-2')
  })

  it('refuses a token issued for another ABHA address', async () => {
    const c = await clinic()
    await verifiedAbha(c)
    await consultation(c)
    await linking.sweep()
    await worker.runOnce()
    await bridge('/api/v3/hip/token/on-generate-token', { abhaAddress: 'someone.else@sbx', linkToken: 'opaque', response: { requestId: requestIdOf(lastCall(PATHS.token)) } })
    expect(await ctx.prisma.abdmLinkToken.findFirstOrThrow({ where: { patientId: c.patient.id } })).toMatchObject({ status: 'refused', errorCode: 'ADDRESS_MISMATCH', token: null })
  })
})

describe('patients without an ABHA', () => {
  it('asks ABDM to text a newly signed visit once, and never for old visits or patients who opted out of SMS', async () => {
    const c = await clinic()
    const visit = await consultation(c)
    await linking.sweep()
    await worker.runOnce()
    const notice = lastCall(PATHS.sms)
    expect(notice.headers['X-HIP-ID']).toBeUndefined()
    expect(notice.body).toEqual({ notification: { phoneNo: '9845211029', hip: { id: FACILITY, name: expect.any(String) } } })
    await bridge('/api/v3/patients/sms/on-notify', { acknowledgement: { status: 'SUCCESS' }, response: { requestId: requestIdOf(notice) } })
    expect(await ctx.prisma.abdmSmsNotice.count({ where: { encounterId: visit.id } })).toBe(1)

    await linking.sweep()
    await worker.runOnce()
    expect(callsTo(PATHS.sms)).toHaveLength(1)

    await ctx.prisma.patient.update({ where: { id: c.patient.id }, data: { notifySms: false } })
    await consultation(c)
    await linking.sweep()
    await worker.runOnce()
    expect(callsTo(PATHS.sms)).toHaveLength(1)

    await ctx.prisma.patient.update({ where: { id: c.patient.id }, data: { notifySms: true } })
    await ctx.prisma.$executeRaw`update encounters set signed_at = now() - interval '2 days'`
    await linking.sweep()
    await worker.runOnce()
    expect(callsTo(PATHS.sms)).toHaveLength(1)
  })
})

describe('patient-started linking', () => {
  const discovery = (transactionId: string, overrides: Record<string, unknown> = {}) => ({
    requestId: randomUUID(), timestamp: new Date().toISOString(), transactionId,
    patient: { id: ABHA_ADDRESS, name: 'Ananya Sharma', gender: 'F', yearOfBirth: 1993, verifiedIdentifiers: [{ type: 'MOBILE', value: '+91-9845211029' }], unverifiedIdentifiers: [], ...overrides },
    hipId: FACILITY,
  })

  async function connectSms(c: Clinic) {
    await c.owner.put('/v1/messaging/channels/sms').send({ senderId: 'AURAHC', authKey: 'msg91-key' }).expect(200)
  }

  async function discovered(c: Clinic) {
    const transactionId = randomUUID()
    const discoverId = await bridge('/api/v3/hip/patient/care-context/discover', discovery(transactionId))
    await worker.runOnce()
    return { transactionId, discoverId, answer: lastCall(PATHS.onDiscover) }
  }

  it('offers the matching visits, texts a code through the clinic’s MSG91 template, and links what the code confirms', async () => {
    const c = await clinic()
    await connectSms(c)
    const visit = await consultation(c, { prescription: true })
    const { transactionId, discoverId, answer } = await discovered(c)
    expect(answer.headers['X-HIU-ID']).toBe(FACILITY)
    expect(answer.body).toEqual({
      transactionId,
      patient: [
        { referenceNumber: c.patient.mrn, display: 'Ananya Sharma', hiType: 'OPConsultation', count: 1, careContexts: [{ referenceNumber: visit.reference, display: expect.any(String) }] },
        { referenceNumber: c.patient.mrn, display: 'Ananya Sharma', hiType: 'Prescription', count: 1, careContexts: [{ referenceNumber: visit.reference, display: expect.any(String) }] },
      ],
      matchedBy: ['MOBILE'],
      response: { requestId: discoverId },
    })

    const initId = await bridge('/api/v3/hip/link/care-context/init', { requestId: randomUUID(), transactionId, abhaAddress: ABHA_ADDRESS, patient: [{ referenceNumber: c.patient.mrn, careContexts: [{ referenceNumber: visit.reference }] }] })
    await worker.runOnce()
    expect(sms.sent).toHaveLength(1)
    const [message] = sms.sent
    expect(message).toMatchObject({ to: '919845211029', template: { ref: TEMPLATE, locale: 'en' } })
    const code = message!.template!.parameters[0]!
    expect(code).toMatch(/^\d{6}$/)
    const onInit = lastCall(PATHS.onInit)
    expect(onInit.body).toMatchObject({ transactionId, link: { authenticationType: 'DIRECT', meta: { communicationMedium: 'MOBILE', communicationHint: 'OTP' } }, response: { requestId: initId } })
    const linkReference = onInit.body!.link.referenceNumber as string

    // The code is nowhere but the SMS: not stored, not in the inbox.
    const request = await ctx.prisma.abdmLinkRequest.findFirstOrThrow({ where: { linkReference } })
    expect(request.otpHash).not.toContain(code)
    expect(JSON.stringify(request)).not.toContain(`"${code}"`)
    expect(await ctx.prisma.message.count()).toBe(0)

    const wrong = code === '000000' ? '111111' : '000000'
    await bridge('/api/v3/hip/link/care-context/confirm', { requestId: randomUUID(), confirmation: { linkRefNumber: linkReference, token: wrong } })
    await worker.runOnce()
    expect(lastCall(PATHS.onConfirm).body).toMatchObject({ error: { code: 'OTP_INVALID', message: expect.stringContaining('2 tries left') } })

    const confirmId = await bridge('/api/v3/hip/link/care-context/confirm', { requestId: randomUUID(), confirmation: { linkRefNumber: linkReference, token: code } })
    await worker.runOnce()
    expect(lastCall(PATHS.onConfirm).body).toEqual({
      patient: [expect.objectContaining({ hiType: 'OPConsultation', count: 1 }), expect.objectContaining({ hiType: 'Prescription', count: 1 })],
      response: { requestId: confirmId },
    })
    expect(await ctx.prisma.abdmCareContextLink.findFirstOrThrow({ where: { encounterId: visit.id } })).toMatchObject({ status: 'linked', source: 'user_initiated', abhaAddress: ABHA_ADDRESS })
    expect(await ctx.prisma.abdmLinkRequest.findFirstOrThrow({ where: { linkReference } })).toMatchObject({ status: 'linked', otpHash: null })

    // The same code again is refused, and a new discovery finds nothing left to link.
    await bridge('/api/v3/hip/link/care-context/confirm', { requestId: randomUUID(), confirmation: { linkRefNumber: linkReference, token: code } })
    await worker.runOnce()
    expect(lastCall(PATHS.onConfirm).body).toMatchObject({ error: { code: 'LINK_REQUEST_CLOSED' } })
    const again = await discovered(c)
    expect(again.answer.body).toMatchObject({ error: { code: 'ABDM-1010', message: 'Patient not found' } })
    expect(again.answer.body!.patient).toBeUndefined()
  })

  it('offers nothing when the details do not match one patient', async () => {
    const c = await clinic()
    await consultation(c)
    const transactionId = randomUUID()
    await bridge('/api/v3/hip/patient/care-context/discover', discovery(transactionId, { yearOfBirth: 2005 }))
    await worker.runOnce()
    expect(lastCall(PATHS.onDiscover).body).toMatchObject({ transactionId, error: { code: 'ABDM-1010' } })
  })

  it('refuses to link when the clinic has no SMS channel, and stops after three wrong codes', async () => {
    const c = await clinic()
    const visit = await consultation(c)
    const first = await discovered(c)
    await bridge('/api/v3/hip/link/care-context/init', { transactionId: first.transactionId, abhaAddress: ABHA_ADDRESS, patient: [{ referenceNumber: c.patient.mrn, careContexts: [{ referenceNumber: visit.reference }] }] })
    await worker.runOnce()
    expect(lastCall(PATHS.onInit).body).toMatchObject({ transactionId: first.transactionId, error: { code: 'HIP_OTP_UNAVAILABLE' } })
    expect(sms.sent).toHaveLength(0)

    await connectSms(c)
    const second = await discovered(c)
    // Only offered visits can be chosen.
    await bridge('/api/v3/hip/link/care-context/init', { transactionId: second.transactionId, abhaAddress: ABHA_ADDRESS, patient: [{ referenceNumber: c.patient.mrn, careContexts: [{ referenceNumber: 'EN-999999' }] }] })
    await worker.runOnce()
    expect(lastCall(PATHS.onInit).body).toMatchObject({ error: { code: 'CARE_CONTEXT_UNKNOWN' } })

    const third = await discovered(c)
    await bridge('/api/v3/hip/link/care-context/init', { transactionId: third.transactionId, abhaAddress: ABHA_ADDRESS, patient: [{ referenceNumber: c.patient.mrn, careContexts: [{ referenceNumber: visit.reference }] }] })
    await worker.runOnce()
    const linkReference = lastCall(PATHS.onInit).body!.link.referenceNumber as string
    const code = sms.sent.at(-1)!.template!.parameters[0]!
    const wrong = code === '000000' ? '111111' : '000000'
    for (let attempt = 0; attempt < 3; attempt++) {
      await bridge('/api/v3/hip/link/care-context/confirm', { confirmation: { linkRefNumber: linkReference, token: wrong } })
      await worker.runOnce()
    }
    expect(lastCall(PATHS.onConfirm).body).toMatchObject({ error: { code: 'OTP_INVALID', message: expect.stringContaining('too many times') } })
    await bridge('/api/v3/hip/link/care-context/confirm', { confirmation: { linkRefNumber: linkReference, token: code } })
    await worker.runOnce()
    expect(lastCall(PATHS.onConfirm).body).toMatchObject({ error: { code: 'LINK_REQUEST_CLOSED' } })
    expect(await ctx.prisma.abdmCareContextLink.count()).toBe(0)
  })

  it('never offers one clinic’s visits for a discovery sent to another clinic’s facility', async () => {
    const a = await clinic('owner-a@aura.test')
    await consultation(a)
    const { browser: other, orgId: otherOrg } = await createOwner(ctx, 'owner-b@aura.test')
    const otherBranch = (await other.get('/v1/branches').set('X-Org-Id', otherOrg).expect(200)).body.data[0].id as string
    await other.put(`/v1/abdm/facilities/${otherBranch}`).set('X-Org-Id', otherOrg).send({ facilityId: 'IN2810099999', hipEnabled: true, hiuEnabled: false }).expect(200)

    const transactionId = randomUUID()
    await ctx.browser().post('/abdm/api/v3/hip/patient/care-context/discover').unset('Origin').set('Authorization', 'Bearer sandbox-issued-token').set('REQUEST-ID', randomUUID()).set('X-HIP-ID', 'IN2810099999').send(discovery(transactionId)).expect(202)
    await worker.runOnce()
    await worker.runOnce()
    expect(lastCall(PATHS.onDiscover).body).toMatchObject({ transactionId, error: { code: 'ABDM-1010' } })
  })
})
