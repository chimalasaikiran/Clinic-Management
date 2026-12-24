import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AbdmWorker } from '../../src/modules/abdm/abdm.worker'
import { decrypt, generateKeys } from '../../src/modules/abdm/fidelius'
import { ABDM_FETCH, AbdmFetch, AbdmGateway } from '../../src/modules/abdm/gateway.client'
import { AbdmHipLinkingService } from '../../src/modules/abdm/hip-linking.service'
import { AbdmHipTransferService } from '../../src/modules/abdm/hip-transfer.service'
import { localDate } from '../../src/modules/scheduling/clinic-time'
import { Browser, createOwner, resetState, startApp, stopApp, TestContext } from './helpers'

// A stand-in for the ABDM gateway and for a requester's data push URL. Every call is recorded with its headers.
type Call = { host: string; path: string; headers: Record<string, string>; body: Record<string, any> | null }
const abdm = { script: {} as Record<string, number[]>, calls: [] as Call[] }
const fakeFetch: AbdmFetch = async (input, init) => {
  const url = new URL(String(input))
  abdm.calls.push({ host: url.host, path: url.pathname, headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null })
  if (url.pathname === '/api/hiecm/gateway/v3/sessions') return new Response(JSON.stringify({ accessToken: 'sandbox-token', expiresIn: 1200 }), { status: 202 })
  const status = abdm.script[url.pathname]?.shift() ?? 202
  return new Response(status < 300 ? null : JSON.stringify({ error: { code: `HTTP_${status}`, message: 'Refused' } }), { status })
}
const callsTo = (path: string) => abdm.calls.filter((call) => call.path === path)
const lastCall = (path: string) => callsTo(path).at(-1)!

const ABDM_ENV = { ABDM_CLIENT_ID: 'SBX_TEST_CLIENT', ABDM_CLIENT_SECRET: 'sandbox-secret', ABDM_SECRET_KEY: Buffer.alloc(32, 5).toString('base64'), ABDM_WORKER: 'false' }
const FACILITY = 'IN2810014366'
// Sandbox test identity values only: never a real person.
const ABHA_ADDRESS = 'ananya.sharma92@sbx'
const PUSH_URL = 'https://hiu.example.org/data/push'
const PATHS = {
  token: '/api/hiecm/v3/token/generate-token',
  link: '/api/hiecm/hip/v3/link/carecontext',
  onNotify: '/api/hiecm/consent/v3/request/hip/on-notify',
  onRequest: '/api/hiecm/data-flow/v3/health-information/hip/on-request',
  notify: '/api/hiecm/data-flow/v3/health-information/notify',
  push: '/data/push',
}

let ctx: TestContext
let worker: AbdmWorker
let linking: AbdmHipLinkingService
let transfers: AbdmHipTransferService

beforeAll(async () => {
  ctx = await startApp([{ provide: ABDM_FETCH, useValue: fakeFetch }], ABDM_ENV)
  worker = ctx.app.get(AbdmWorker)
  linking = ctx.app.get(AbdmHipLinkingService)
  transfers = ctx.app.get(AbdmHipTransferService)
})
afterAll(async () => {
  await stopApp(ctx)
})
beforeEach(async () => {
  await resetState(ctx)
  abdm.script = {}
  abdm.calls.length = 0
  ctx.app.get(AbdmGateway).invalidate()
})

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
  await owner.put(`/v1/abdm/facilities/${branchId}`).send({ facilityId: FACILITY, hipEnabled: true, hiuEnabled: false }).expect(200)
  await ctx.prisma.patientAbhaLink.create({ data: { orgId, patientId: patient.id, abhaNumber: '91-1234-5678-9012', abhaAddress: ABHA_ADDRESS, addresses: [ABHA_ADDRESS], kycVerified: true, source: 'abha_number' } })
  return { owner, orgId, branchId, practitioner, patient }
}
type Clinic = Awaited<ReturnType<typeof clinic>>

async function consultation(c: Clinic) {
  const appointment = (await c.owner.post('/v1/appointments').send({ patientId: c.patient.id, practitionerId: c.practitioner.id, branchId: c.branchId, date: localDate(new Date(), 'Asia/Kolkata'), channel: 'walk_in', waitingQueue: true, arrivedNow: true, reason: 'Chest discomfort review' }).expect(201)).body.data
  const encounter = (await c.owner.post('/v1/encounters').send({ appointmentId: appointment.id }).expect(201)).body.data
  await c.owner.patch(`/v1/encounters/${encounter.id}`).send({ chiefComplaint: 'Exertional chest tightness', subjective: 'Staff-only draft text', plan: 'ECG and review', version: encounter.version }).expect(200)
  await c.owner.post(`/v1/patients/${c.patient.id}/diagnoses`).send({ encounterId: encounter.id, icd: 'I20.9', name: 'Angina pectoris, unspecified', description: 'Exertional symptoms, stable pattern.' }).expect(201)
  await c.owner.post(`/v1/patients/${c.patient.id}/vitals`).send({ encounterId: encounter.id, systolic: 132, diastolic: 84, pulse: 78, respiration: 16, temperatureF: 98.4, spo2: 98, weightKg: 64.2, heightCm: 168 }).expect(201)
  await c.owner.post(`/v1/patients/${c.patient.id}/prescriptions`).send({ encounterId: encounter.id, indication: 'Back pain', precautionAcknowledged: true, items: [NAPROXEN] }).expect(201)
  await c.owner.post(`/v1/encounters/${encounter.id}/sign`).expect(200)
  return encounter as { id: string; reference: string }
}

async function bridge(path: string, body: Record<string, unknown>, requestId = randomUUID()) {
  await ctx.browser().post(`/abdm${path}`).unset('Origin').set('Authorization', 'Bearer sandbox-issued-token').set('REQUEST-ID', requestId).set('TIMESTAMP', new Date().toISOString()).set('X-HIP-ID', FACILITY).send(body).expect(202)
  await worker.runOnce()
  await worker.runOnce()
  return requestId
}

// A visit linked to the patient's ABHA address, as C2 leaves it.
async function linkedVisit(c: Clinic) {
  const visit = await consultation(c)
  await linking.sweep()
  await worker.runOnce()
  if (callsTo(PATHS.token).length) {
    await bridge('/api/v3/hip/token/on-generate-token', { abhaAddress: ABHA_ADDRESS, linkToken: 'opaque-link-token', response: { requestId: lastCall(PATHS.token).headers['REQUEST-ID'] } })
    await linking.sweep()
    await worker.runOnce()
  }
  await bridge('/api/v3/link/on_carecontext', { abhaAddress: ABHA_ADDRESS, status: 'Successfully Linked care context', response: { requestId: lastCall(PATHS.link).headers['REQUEST-ID'] } })
  return visit
}

const year = new Date().getUTCFullYear()
const consentDetail = (consentId: string, references: string[], overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 'v3',
  consentId,
  createdAt: new Date().toISOString(),
  patient: { id: ABHA_ADDRESS },
  careContexts: references.map((reference) => ({ patientReference: 'PT-000001', careContextReference: reference })),
  purpose: { text: 'Care Management', code: 'CAREMGT' },
  hip: { id: FACILITY, name: 'Aura Health', type: 'HIP' },
  hiu: { id: 'city-hiu', name: 'City Hospital', type: 'HIU' },
  requester: { name: 'Dr. Kavya Rao' },
  hiTypes: ['OPConsultation', 'Prescription'],
  permission: { accessMode: 'VIEW', dateRange: { from: `${year - 1}-01-01T00:00:00.000Z`, to: `${year + 1}-01-01T00:00:00.000Z` }, dataEraseAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), frequency: { unit: 'HOUR', value: 1, repeats: 0 } },
  ...overrides,
})
const grant = (consentId: string, references: string[], overrides: Record<string, unknown> = {}) =>
  bridge('/api/v3/consent/request/hip/notify', { notification: { status: 'GRANTED', consentId, consentDetail: consentDetail(consentId, references, overrides), signature: 'consent-manager-signature', grantAcknowledgement: false } })

// The requester's side: its own key pair, as a PHR app or HIU makes one.
function requester() {
  const keys = generateKeys()
  return {
    keys,
    keyMaterial: { cryptoAlg: 'ECDH', curve: 'Curve25519', dhPublicKey: { expiry: new Date(Date.now() + 3_600_000).toISOString(), parameters: 'Curve25519/32byte random key', keyValue: keys.publicKey }, nonce: keys.nonce },
  }
}
const ask = (consentId: string, transactionId: string, keyMaterial: unknown, overrides: Record<string, unknown> = {}) =>
  bridge('/api/v3/hip/health-information/request', {
    transactionId,
    hiRequest: { consent: { id: consentId }, dateRange: { from: `${year}-01-01T00:00:00.000Z`, to: `${year}-12-31T23:59:59.000Z` }, dataPushUrl: PUSH_URL, keyMaterial, ...overrides },
  })

describe('sharing records under consent', () => {
  it('stores the consent, pushes the consented records encrypted for the requester, reports it and logs each disclosure', async () => {
    const c = await clinic()
    const visit = await linkedVisit(c)

    const notifyId = await grant('consent-1', [visit.reference])
    expect(lastCall(PATHS.onNotify).body).toEqual({ acknowledgement: { status: 'OK', consentId: 'consent-1' }, response: { requestId: notifyId } })
    const stored = await ctx.prisma.abdmConsent.findFirstOrThrow()
    expect(stored).toMatchObject({ status: 'granted', patientId: c.patient.id, hiTypes: ['OPConsultation', 'Prescription'], careContexts: [visit.reference], purposeCode: 'CAREMGT', hiuName: 'City Hospital' })
    expect(stored.detail).not.toContain(ABHA_ADDRESS)

    const hiu = requester()
    const transactionId = randomUUID()
    const requestId = await ask('consent-1', transactionId, hiu.keyMaterial)
    expect(lastCall(PATHS.onRequest).body).toEqual({ hiRequest: { transactionId, sessionStatus: 'ACKNOWLEDGED' }, response: { requestId } })

    expect(await transfers.runOnce()).toBe(1)
    const [push] = callsTo(PATHS.push)
    expect(push!.host).toBe('hiu.example.org')
    expect(push!.headers.Authorization).toBeUndefined()
    expect(push!.body).toMatchObject({ pageNumber: 1, pageCount: 1, transactionId, keyMaterial: { cryptoAlg: 'ECDH', curve: 'Curve25519', dhPublicKey: { expiry: hiu.keyMaterial.dhPublicKey.expiry } } })
    // Only the consented types: the visit's vitals (WellnessRecord) stay behind.
    const entries = push!.body!.entries as Array<{ content: string; media: string; checksum: string; careContextReference: string }>
    expect(entries).toHaveLength(2)
    const documents = entries.map((entry) => {
      expect(entry).toMatchObject({ media: 'application/fhir+json', careContextReference: visit.reference, checksum: expect.stringMatching(/^[0-9a-f]{32}$/) })
      const text = decrypt({ privateKey: hiu.keys.privateKey, peerPublicKey: push!.body!.keyMaterial.dhPublicKey.keyValue, nonce: hiu.keys.nonce, peerNonce: push!.body!.keyMaterial.nonce, ciphertext: entry.content })
      expect(text).not.toContain('Staff-only draft text')
      return JSON.parse(text)
    })
    expect(documents.map((bundle) => bundle.entry[0].resource.title)).toEqual(['Consultation Report', 'Prescription record'])

    await worker.runOnce()
    expect(lastCall(PATHS.notify).body!.notification).toMatchObject({
      consentId: 'consent-1', transactionId, notifier: { type: 'HIP', id: FACILITY },
      statusNotification: { sessionStatus: 'TRANSFERRED', hipId: FACILITY, statusResponses: [{ careContextReference: visit.reference, hiStatus: 'DELIVERED' }] },
    })
    expect(await ctx.prisma.abdmDataTransfer.findFirstOrThrow()).toMatchObject({ status: 'transferred', pageCount: 1, entryCount: 2 })

    const sharing = (await c.owner.get(`/v1/abdm/patients/${c.patient.id}/sharing`).expect(200)).body.data
    expect(sharing.consents).toEqual([expect.objectContaining({ consentId: 'consent-1', status: 'granted', hiuName: 'City Hospital' })])
    expect(sharing.disclosures.map((d: { hiType: string }) => d.hiType).sort()).toEqual(['OPConsultation', 'Prescription'])
    expect(sharing.disclosures[0]).toMatchObject({ status: 'delivered', hiuName: 'City Hospital', encounter: { id: visit.id } })

    // The same request redelivered is not served twice.
    await ask('consent-1', transactionId, hiu.keyMaterial)
    expect(await transfers.runOnce()).toBe(0)
    expect(callsTo(PATHS.push)).toHaveLength(1)
  })

  it('refuses requests the consent does not allow', async () => {
    const c = await clinic()
    const visit = await linkedVisit(c)
    const hiu = requester()

    await ask('no-such-consent', randomUUID(), hiu.keyMaterial)
    expect(lastCall(PATHS.onRequest).body).toMatchObject({ hiRequest: { sessionStatus: 'ERRORED' }, error: { code: 'ABDM-1112' } })

    await grant('consent-1', [visit.reference])
    await ask('consent-1', randomUUID(), hiu.keyMaterial, { dateRange: { from: `${year - 5}-01-01T00:00:00.000Z`, to: `${year}-12-31T00:00:00.000Z` } })
    expect(lastCall(PATHS.onRequest).body).toMatchObject({ error: { code: 'DATE_RANGE_OUTSIDE_CONSENT' } })

    for (const url of ['http://hiu.example.org/push', 'https://169.254.169.254/latest/meta-data']) {
      await ask('consent-1', randomUUID(), hiu.keyMaterial, { dataPushUrl: url })
      expect(lastCall(PATHS.onRequest).body).toMatchObject({ error: { code: 'DATA_PUSH_URL_INVALID' } })
    }
    await ask('consent-1', randomUUID(), { ...hiu.keyMaterial, dhPublicKey: { ...hiu.keyMaterial.dhPublicKey, expiry: '2020-01-01T00:00:00Z' } })
    expect(lastCall(PATHS.onRequest).body).toMatchObject({ error: { code: 'KEY_EXPIRED' } })

    await bridge('/api/v3/consent/request/hip/notify', { notification: { status: 'REVOKED', consentId: 'consent-1' } })
    expect(lastCall(PATHS.onNotify).body).toMatchObject({ acknowledgement: { status: 'OK', consentId: 'consent-1' } })
    expect(await ctx.prisma.abdmConsent.findFirstOrThrow()).toMatchObject({ status: 'revoked' })
    await ask('consent-1', randomUUID(), hiu.keyMaterial)
    expect(lastCall(PATHS.onRequest).body).toMatchObject({ error: { code: 'ABDM-1062' } })

    await grant('consent-2', [visit.reference], { permission: { ...consentDetail('x', []).permission, dataEraseAt: new Date(Date.now() - 1000).toISOString() } })
    await ask('consent-2', randomUUID(), hiu.keyMaterial)
    expect(lastCall(PATHS.onRequest).body).toMatchObject({ error: { code: 'ABDM-1061' } })

    expect(await transfers.runOnce()).toBe(0)
    expect(callsTo(PATHS.push)).toHaveLength(0)
    expect(await ctx.prisma.abdmDisclosure.count()).toBe(0)
  })

  it('stops a transfer whose consent was revoked before the push, and sends nothing for visits not linked to the address', async () => {
    const c = await clinic()
    const visit = await linkedVisit(c)
    const unlinked = await consultation(c)
    const hiu = requester()

    await grant('consent-1', [visit.reference])
    await ask('consent-1', randomUUID(), hiu.keyMaterial)
    await bridge('/api/v3/consent/request/hip/notify', { notification: { status: 'REVOKED', consentId: 'consent-1' } })
    await transfers.runOnce()
    await worker.runOnce()
    expect(callsTo(PATHS.push)).toHaveLength(0)
    expect(lastCall(PATHS.notify).body!.notification.statusNotification).toMatchObject({ sessionStatus: 'FAILED', statusResponses: [{ careContextReference: visit.reference, hiStatus: 'ERRORED' }] })

    // A consent naming a visit that was never linked to this ABHA address gets nothing for it.
    await grant('consent-2', [unlinked.reference])
    await ask('consent-2', randomUUID(), hiu.keyMaterial)
    await transfers.runOnce()
    await worker.runOnce()
    expect(callsTo(PATHS.push)).toHaveLength(0)
    expect(lastCall(PATHS.notify).body!.notification.statusNotification).toMatchObject({ sessionStatus: 'FAILED', statusResponses: [{ careContextReference: unlinked.reference, hiStatus: 'ERRORED' }] })
    expect(await ctx.prisma.abdmDisclosure.count()).toBe(0)
  })

  it('tries a failed push again, and reports failure after the third attempt', async () => {
    const c = await clinic()
    const visit = await linkedVisit(c)
    await grant('consent-1', [visit.reference])
    await ask('consent-1', randomUUID(), requester().keyMaterial)
    abdm.script[PATHS.push] = [503, 503, 503]

    await transfers.runOnce()
    expect(await ctx.prisma.abdmDataTransfer.findFirstOrThrow()).toMatchObject({ status: 'acknowledged', attempts: 1, errorCode: 'HTTP_503' })
    await transfers.runOnce(new Date(Date.now() + 2 * 60_000))
    await transfers.runOnce(new Date(Date.now() + 10 * 60_000))
    expect(callsTo(PATHS.push)).toHaveLength(3)
    expect(await ctx.prisma.abdmDataTransfer.findFirstOrThrow()).toMatchObject({ status: 'failed', attempts: 3 })
    await worker.runOnce()
    expect(lastCall(PATHS.notify).body!.notification.statusNotification.sessionStatus).toBe('FAILED')
    expect(await ctx.prisma.abdmDisclosure.count()).toBe(0)
  })
})
