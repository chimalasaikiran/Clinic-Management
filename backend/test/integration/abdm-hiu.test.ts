import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AbdmWorker } from '../../src/modules/abdm/abdm.worker'
import { encrypt, generateKeys } from '../../src/modules/abdm/fidelius'
import { ABDM_FETCH, AbdmFetch, AbdmGateway } from '../../src/modules/abdm/gateway.client'
import { AbdmHiuService } from '../../src/modules/abdm/hiu.service'
import { createOwner, resetState, startApp, stopApp, TestContext } from './helpers'

// A stand-in for the ABDM gateway. Every call is recorded with its headers.
type Call = { path: string; headers: Record<string, string>; body: Record<string, any> | null }
const abdm = { calls: [] as Call[] }
const fakeFetch: AbdmFetch = async (input, init) => {
  const url = new URL(String(input))
  abdm.calls.push({ path: url.pathname, headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null })
  if (url.pathname === '/api/hiecm/gateway/v3/sessions') return new Response(JSON.stringify({ accessToken: 'sandbox-token', expiresIn: 1200 }), { status: 202 })
  return new Response(null, { status: 202 })
}
const callsTo = (path: string) => abdm.calls.filter((call) => call.path === path)
const lastCall = (path: string) => callsTo(path).at(-1)!

const ABDM_ENV = { ABDM_CLIENT_ID: 'SBX_TEST_CLIENT', ABDM_CLIENT_SECRET: 'sandbox-secret', ABDM_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'), ABDM_WORKER: 'false' }
const FACILITY = 'IN2810014366'
const OTHER_HIP = 'IN0410000183'
// Sandbox test identity values only: never a real person.
const ABHA_ADDRESS = 'ananya.sharma92@sbx'
const REG_NO = 'TSMC-TEST-00417'
const PATHS = {
  init: '/api/hiecm/consent/v3/request/init',
  status: '/api/hiecm/consent/v3/request/status',
  onNotify: '/api/hiecm/consent/v3/request/hiu/on-notify',
  fetch: '/api/hiecm/consent/v3/fetch',
  hiRequest: '/api/hiecm/data-flow/v3/health-information/request',
  notify: '/api/hiecm/data-flow/v3/health-information/notify',
}

let ctx: TestContext
let worker: AbdmWorker
let hiu: AbdmHiuService

beforeAll(async () => {
  ctx = await startApp([{ provide: ABDM_FETCH, useValue: fakeFetch }], ABDM_ENV)
  worker = ctx.app.get(AbdmWorker)
  hiu = ctx.app.get(AbdmHiuService)
})
afterAll(async () => {
  await stopApp(ctx)
})
beforeEach(async () => {
  await resetState(ctx)
  abdm.calls.length = 0
  ctx.app.get(AbdmGateway).invalidate()
})

async function clinic({ registration = REG_NO as string | null, abha = true, hiuEnabled = true } = {}) {
  const { browser, orgId } = await createOwner(ctx)
  const owner = {
    get: (url: string) => browser.get(url).set('X-Org-Id', orgId),
    post: (url: string) => browser.post(url).set('X-Org-Id', orgId),
    put: (url: string) => browser.put(url).set('X-Org-Id', orgId),
  }
  const branchId = (await owner.get('/v1/branches').expect(200)).body.data[0].id as string
  const patient = (await owner.post('/v1/patients').send({ title: 'Ms.', fullName: 'Ananya Sharma', mobile: '9845211029', pinCode: '500084', dateOfBirth: '1992-04-18', gender: 'female', homeBranchId: branchId }).expect(201)).body.data
  await owner.put(`/v1/abdm/facilities/${branchId}`).send({ facilityId: FACILITY, hipEnabled: true, hiuEnabled }).expect(200)
  if (abha) await ctx.prisma.patientAbhaLink.create({ data: { orgId, patientId: patient.id, abhaNumber: '91-1234-5678-9012', abhaAddress: ABHA_ADDRESS, addresses: [ABHA_ADDRESS], kycVerified: true, source: 'abha_number' } })
  const membership = await ctx.prisma.membership.findFirstOrThrow({ where: { orgId }, select: { id: true, userId: true } })
  const staff = await ctx.prisma.staffMember.findFirst({ where: { membershipId: membership.id } })
  if (staff) await ctx.prisma.staffMember.update({ where: { id: staff.id }, data: { councilNumber: registration } })
  else await ctx.prisma.staffMember.create({ data: { orgId, staffCode: 'STF-900', type: 'doctor', fullName: 'Siddharth Verma', department: 'General Medicine', designation: 'Consultant', councilNumber: registration, membershipId: membership.id, createdById: membership.userId } })
  return { owner, orgId, branchId, patient, userId: membership.userId }
}
type Clinic = Awaited<ReturnType<typeof clinic>>

const year = new Date().getUTCFullYear()
const ask = (c: Clinic, overrides: Record<string, unknown> = {}) =>
  c.owner.post(`/v1/abdm/patients/${c.patient.id}/record-requests`).send({ branchId: c.branchId, hiTypes: ['OPConsultation', 'Prescription'], dateFrom: `${year - 2}-01-01`, dateTo: `${year}-01-31`, keepDays: 30, ...overrides })

async function bridge(path: string, body: Record<string, unknown>, requestId = randomUUID()) {
  await ctx.browser().post(`/abdm${path}`).unset('Origin').set('Authorization', 'Bearer sandbox-issued-token').set('REQUEST-ID', requestId).set('TIMESTAMP', new Date().toISOString()).set('X-HIU-ID', FACILITY).send(body).expect(202)
  await worker.runOnce()
  await worker.runOnce()
  return requestId
}

const consentDetail = (consentId: string, references: string[], eraseAt = new Date(Date.now() + 30 * 86_400_000)) => ({
  schemaVersion: 'v3',
  consentId,
  createdAt: new Date().toISOString(),
  patient: { id: ABHA_ADDRESS },
  careContexts: references.map((reference) => ({ patientReference: 'MRN-8812', careContextReference: reference })),
  purpose: { text: 'Care Management', code: 'CAREMGT' },
  hip: { id: OTHER_HIP, name: 'Sandbox City Hospital' },
  hiu: { id: FACILITY },
  consentManager: { id: 'sbx' },
  requester: { name: 'Siddharth Verma' },
  hiTypes: ['OPConsultation'],
  permission: { accessMode: 'VIEW', dateRange: { from: `${year - 2}-01-01T00:00:00.000Z`, to: `${year}-01-31T00:00:00.000Z` }, dataEraseAt: eraseAt.toISOString(), frequency: { unit: 'HOUR', value: 1, repeats: 0 } },
})

// A FHIR document as another facility would send it (NRCeS OPConsultRecord shape, trimmed).
const document = (title: string, date: string) => ({
  resourceType: 'Bundle',
  type: 'document',
  timestamp: date,
  entry: [{ resource: { resourceType: 'Composition', status: 'final', type: { coding: [{ system: 'http://snomed.info/sct', code: '371530004', display: 'Clinical consultation report' }] }, title, date } }],
})

// The other facility's side of a transfer: its own keys, encrypting for the key material we sent.
function sender(request: Record<string, any>) {
  const keys = generateKeys()
  const ours = request.hiRequest.keyMaterial
  const entry = (bundle: unknown, reference: string, checksum?: string) => {
    const plaintext = JSON.stringify(bundle)
    return {
      content: encrypt({ privateKey: keys.privateKey, peerPublicKey: ours.dhPublicKey.keyValue, nonce: keys.nonce, peerNonce: ours.nonce, plaintext }),
      media: 'application/fhir+json',
      checksum: checksum ?? createHash('md5').update(plaintext).digest('hex'),
      careContextReference: reference,
    }
  }
  const keyMaterial = { cryptoAlg: 'ECDH', curve: 'Curve25519', dhPublicKey: { expiry: ours.dhPublicKey.expiry, parameters: 'Curve25519/32byte random key', keyValue: keys.publicKey }, nonce: keys.nonce }
  const url = new URL(request.hiRequest.dataPushUrl)
  return { entry, keyMaterial, path: url.pathname, push: (body: Record<string, unknown>) => ctx.browser().post(url.pathname).unset('Origin').send(body) }
}

// Request, approval and fetched consent, as far as the request for data.
async function granted(c: Clinic, references = ['OPD-2025-0412', 'OPD-2025-0977']) {
  await ask(c).expect(201)
  await worker.runOnce()
  await bridge('/api/v3/hiu/consent/request/on-init', { consentRequest: { id: 'consent-request-1' }, response: { requestId: lastCall(PATHS.init).headers['REQUEST-ID'] } })
  await bridge('/api/v3/hiu/consent/request/notify', { notification: { consentRequestId: 'consent-request-1', status: 'GRANTED', consentArtefacts: [{ id: 'artefact-1' }] } })
  await bridge('/api/v3/hiu/consent/on-fetch', { consent: { status: 'GRANTED', consentDetail: consentDetail('artefact-1', references), signature: 'consent-manager-signature' }, response: { requestId: lastCall(PATHS.fetch).headers['REQUEST-ID'] } })
  await worker.runOnce()
  const request = lastCall(PATHS.hiRequest)
  const transactionId = randomUUID()
  await bridge('/api/v3/hiu/health-information/on-request', { hiRequest: { transactionId, sessionStatus: 'REQUESTED' }, response: { requestId: request.headers['REQUEST-ID'] } })
  return { request: request.body!, transactionId }
}

describe('requesting records from other facilities', () => {
  it('asks for consent, fetches what was granted, receives and decrypts the records, and reports back', async () => {
    const c = await clinic()
    const created = (await ask(c).expect(201)).body.data
    expect(created).toMatchObject({ status: 'requested', abhaAddress: ABHA_ADDRESS, requesterName: 'Siddharth Verma', hiTypes: ['OPConsultation', 'Prescription'], purposeCode: 'CAREMGT' })
    await worker.runOnce()
    const init = lastCall(PATHS.init)
    expect(init.headers['X-HIU-ID']).toBe(FACILITY)
    expect(init.body!.consent).toMatchObject({
      purpose: { code: 'CAREMGT' }, patient: { id: ABHA_ADDRESS }, hiu: { id: FACILITY }, hiTypes: ['OPConsultation', 'Prescription'],
      requester: { name: 'Siddharth Verma', identifier: { type: 'REGNO', value: REG_NO } },
      permission: { accessMode: 'VIEW', dateRange: { from: `${year - 3}-12-31T18:30:00.000Z`, to: `${year}-01-31T18:29:59.999Z` } },
    })

    await bridge('/api/v3/hiu/consent/request/on-init', { consentRequest: { id: 'consent-request-1' }, response: { requestId: init.headers['REQUEST-ID'] } })
    expect(await ctx.prisma.abdmConsentRequest.findFirstOrThrow()).toMatchObject({ status: 'awaiting_patient', consentRequestId: 'consent-request-1' })

    const notifyId = await bridge('/api/v3/hiu/consent/request/notify', { notification: { consentRequestId: 'consent-request-1', status: 'GRANTED', consentArtefacts: [{ id: 'artefact-1' }] } })
    await worker.runOnce()
    expect(lastCall(PATHS.onNotify).body).toEqual({ acknowledgement: [{ status: 'OK', consentId: 'artefact-1' }], response: { requestId: notifyId } })
    expect(lastCall(PATHS.fetch)).toMatchObject({ headers: { 'X-HIU-ID': FACILITY }, body: { consentId: 'artefact-1' } })

    await bridge('/api/v3/hiu/consent/on-fetch', { consent: { status: 'GRANTED', consentDetail: consentDetail('artefact-1', ['OPD-2025-0412', 'OPD-2025-0977']), signature: 'consent-manager-signature' }, response: { requestId: lastCall(PATHS.fetch).headers['REQUEST-ID'] } })
    await worker.runOnce()
    const request = lastCall(PATHS.hiRequest).body!
    expect(request.hiRequest).toMatchObject({ consent: { id: 'artefact-1' }, keyMaterial: { cryptoAlg: 'ECDH', curve: 'Curve25519' } })
    expect(request.hiRequest.dataPushUrl).toMatch(/^https:\/\/api\.clinic\.test\/abdm\/hiu\/data-push\/[A-Za-z0-9_-]{43}$/)
    const artefact = await ctx.prisma.abdmConsentArtefact.findFirstOrThrow()
    expect(artefact).toMatchObject({ status: 'granted', hipId: OTHER_HIP, hipName: 'Sandbox City Hospital', hiTypes: ['OPConsultation'], careContexts: ['OPD-2025-0412', 'OPD-2025-0977'], dataStatus: 'requested' })
    // The push secret is kept only as a hash, and our private key only sealed.
    expect(artefact.pushTokenHash).not.toContain(request.hiRequest.dataPushUrl.split('/').at(-1))
    expect(artefact.keyMaterial).toMatch(/^v1\./)

    const transactionId = randomUUID()
    await bridge('/api/v3/hiu/health-information/on-request', { hiRequest: { transactionId, sessionStatus: 'REQUESTED' }, response: { requestId: lastCall(PATHS.hiRequest).headers['REQUEST-ID'] } })

    const hip = sender(request)
    const visit1 = hip.entry(document('Consultation Report', `${year - 1}-03-14T10:00:00+05:30`), 'OPD-2025-0412')
    await hip.push({ pageNumber: 1, pageCount: 2, transactionId, entries: [visit1, hip.entry(document('Not consented', `${year - 1}-01-01`), 'OPD-OTHER-1')], keyMaterial: hip.keyMaterial }).expect(202)
    // A page pushed twice is stored once.
    await hip.push({ pageNumber: 1, pageCount: 2, transactionId, entries: [visit1], keyMaterial: hip.keyMaterial }).expect(202)
    expect(await ctx.prisma.abdmConsentArtefact.findFirstOrThrow()).toMatchObject({ dataStatus: 'receiving', pagesReceived: [1], pageCount: 2 })
    await hip.push({ pageNumber: 2, pageCount: 2, transactionId, entries: [hip.entry(document('Consultation Report', `${year - 1}-08-02T09:30:00+05:30`), 'OPD-2025-0977', 'string')], keyMaterial: hip.keyMaterial }).expect(202)

    const done = await ctx.prisma.abdmConsentArtefact.findFirstOrThrow()
    expect(done).toMatchObject({ dataStatus: 'received', pushTokenHash: null, keyMaterial: null })
    await worker.runOnce()
    expect(lastCall(PATHS.notify).body!.notification).toMatchObject({
      consentId: 'artefact-1', transactionId, notifier: { type: 'HIU', id: FACILITY },
      statusNotification: { sessionStatus: 'TRANSFERRED', hipId: OTHER_HIP, statusResponses: [{ careContextReference: 'OPD-2025-0412', hiStatus: 'OK' }, { careContextReference: 'OPD-2025-0977', hiStatus: 'OK' }] },
    })
    // Once complete, the address no longer accepts anything.
    await hip.push({ pageNumber: 1, pageCount: 1, transactionId, entries: [visit1], keyMaterial: hip.keyMaterial }).expect(404)

    const held = (await c.owner.get(`/v1/abdm/patients/${c.patient.id}/records`).expect(200)).body.data
    expect(held.requests[0]).toMatchObject({ status: 'granted', artefacts: [{ hipName: 'Sandbox City Hospital', dataStatus: 'received', _count: { records: 2 } }] })
    expect(held.records.map((r: { careContextReference: string; checksumOk: boolean | null; hiType: string }) => [r.careContextReference, r.hiType, r.checksumOk])).toEqual([
      ['OPD-2025-0977', 'OPConsultation', null],
      ['OPD-2025-0412', 'OPConsultation', true],
    ])
    const stored = await ctx.prisma.abdmReceivedRecord.findFirstOrThrow({ where: { careContextReference: 'OPD-2025-0412' } })
    expect(stored.content).not.toContain('Consultation Report')

    const opened = (await c.owner.get(`/v1/abdm/received-records/${stored.id}`).expect(200)).body.data
    expect(opened).toMatchObject({ hipName: 'Sandbox City Hospital', title: 'Consultation Report', bundle: { resourceType: 'Bundle', entry: [{ resource: { title: 'Consultation Report' } }] } })
    expect(await ctx.prisma.auditLog.count({ where: { action: 'abdm.record.viewed', entityId: c.patient.id } })).toBe(1)

    // The patient revokes: the records go at once.
    await bridge('/api/v3/hiu/consent/request/notify', { notification: { consentRequestId: 'consent-request-1', status: 'REVOKED', consentArtefacts: [{ id: 'artefact-1' }] } })
    expect(await ctx.prisma.abdmReceivedRecord.count()).toBe(0)
    expect(await ctx.prisma.abdmConsentArtefact.findFirstOrThrow()).toMatchObject({ status: 'revoked' })
    expect(await ctx.prisma.abdmConsentRequest.findFirstOrThrow()).toMatchObject({ status: 'revoked' })
    await c.owner.get(`/v1/abdm/received-records/${stored.id}`).expect(404)
  })

  it('refuses a request it cannot make honestly', async () => {
    const noRegistration = await clinic({ registration: null })
    expect((await ask(noRegistration).expect(422)).body.error.code).toBe('REGISTRATION_REQUIRED')
    await resetState(ctx)

    const noAbha = await clinic({ abha: false })
    expect((await ask(noAbha).expect(422)).body.error.code).toBe('ABHA_ADDRESS_REQUIRED')
    await resetState(ctx)

    const notHiu = await clinic({ hiuEnabled: false })
    expect((await ask(notHiu).expect(422)).body.error.code).toBe('HIU_NOT_ENABLED')
    await resetState(ctx)

    const c = await clinic()
    expect((await ask(c, { dateFrom: `${year}-02-01`, dateTo: `${year}-01-01` }).expect(422)).body.error.code).toBe('DATE_RANGE_INVALID')
    expect((await ask(c, { hiTypes: ['Gossip'] }).expect(400)).body.error.code).toBe('VALIDATION_FAILED')
    await ask(c).expect(201)
    expect((await ask(c).expect(409)).body.error.code).toBe('REQUEST_OPEN')
    expect(await ctx.prisma.abdmConsentRequest.count()).toBe(1)
  })

  it('records a denial, and asks ABDM where a request stands', async () => {
    const c = await clinic()
    const created = (await ask(c).expect(201)).body.data
    await worker.runOnce()
    await bridge('/api/v3/hiu/consent/request/on-init', { consentRequest: { id: 'consent-request-1' }, response: { requestId: lastCall(PATHS.init).headers['REQUEST-ID'] } })

    await c.owner.post(`/v1/abdm/record-requests/${created.id}/status-check`).expect(200)
    await worker.runOnce()
    expect(lastCall(PATHS.status)).toMatchObject({ headers: { 'X-HIU-ID': FACILITY }, body: { consentRequestId: 'consent-request-1' } })
    await bridge('/api/v3/hiu/consent/request/on-status', { consentRequest: { id: 'consent-request-1', status: 'DENIED' }, response: { requestId: lastCall(PATHS.status).headers['REQUEST-ID'] } })
    expect(await ctx.prisma.abdmConsentRequest.findFirstOrThrow()).toMatchObject({ status: 'denied' })
    expect(callsTo(PATHS.onNotify)).toHaveLength(0)
    // Once it has ended, a new request can be made.
    await ask(c).expect(201)
  })

  it('refuses pushes that do not belong to an open request, and keeps only what decrypts', async () => {
    const c = await clinic()
    const { request, transactionId } = await granted(c, ['OPD-2025-0412'])
    const hip = sender(request)
    const base = { pageNumber: 1, pageCount: 1, transactionId, keyMaterial: hip.keyMaterial }

    await ctx.browser().post('/abdm/hiu/data-push/not-a-real-secret').unset('Origin').send({ ...base, entries: [] }).expect(404)
    await hip.push({ ...base, pageNumber: 3 }).expect(400)
    await hip.push({ ...base, transactionId: randomUUID(), entries: [] }).expect(400)
    expect(await ctx.prisma.abdmReceivedRecord.count()).toBe(0)

    // Encrypted for someone else's key: nothing readable arrives, and ABDM is told so.
    const stranger = generateKeys()
    const unreadable = { content: encrypt({ privateKey: stranger.privateKey, peerPublicKey: stranger.publicKey, nonce: stranger.nonce, peerNonce: stranger.nonce, plaintext: '{}' }), media: 'application/fhir+json', checksum: 'string', careContextReference: 'OPD-2025-0412' }
    await hip.push({ ...base, entries: [unreadable] }).expect(202)
    expect(await ctx.prisma.abdmConsentArtefact.findFirstOrThrow()).toMatchObject({ dataStatus: 'failed', errorCode: 'NOTHING_READABLE' })
    await worker.runOnce()
    expect(lastCall(PATHS.notify).body!.notification.statusNotification).toMatchObject({ sessionStatus: 'FAILED', statusResponses: [{ careContextReference: 'OPD-2025-0412', hiStatus: 'ERRORED' }] })
  })

  it('gives up on records that never arrive, and erases records on their erase date', async () => {
    const c = await clinic()
    const { request, transactionId } = await granted(c, ['OPD-2025-0412'])
    await hiu.sweep(new Date(Date.now() + 2 * 60 * 60_000))
    expect(await ctx.prisma.abdmConsentArtefact.findFirstOrThrow()).toMatchObject({ dataStatus: 'failed', errorCode: 'DATA_NOT_RECEIVED' })

    // Asked again, the records arrive; the sweep removes them once the erase date passes.
    const artefact = await ctx.prisma.abdmConsentArtefact.findFirstOrThrow()
    await c.owner.post(`/v1/abdm/consent-artefacts/${artefact.id}/refetch`).expect(200)
    await worker.runOnce()
    const again = lastCall(PATHS.hiRequest).body!
    expect(again.hiRequest.dataPushUrl).not.toBe(request.hiRequest.dataPushUrl)
    const hip = sender(again)
    await hip.push({ pageNumber: 1, pageCount: 1, transactionId: null, entries: [hip.entry(document('Consultation Report', `${year - 1}-03-14`), 'OPD-2025-0412')], keyMaterial: hip.keyMaterial }).expect(202)
    expect(await ctx.prisma.abdmReceivedRecord.count()).toBe(1)
    expect(transactionId).toBeTruthy()

    await hiu.sweep(new Date(Date.now() + 31 * 86_400_000))
    expect(await ctx.prisma.abdmReceivedRecord.count()).toBe(0)
    expect(await ctx.prisma.abdmConsentArtefact.findFirstOrThrow()).toMatchObject({ status: 'expired' })
  })
})
