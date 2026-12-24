import { createPrivateKey, X509Certificate } from 'node:crypto'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ABDM_FETCH, AbdmFetch, AbdmGateway } from '../../src/modules/abdm/gateway.client'
import { NhcxMessagesService } from '../../src/modules/nhcx/messages.service'
import { jweDecrypt, jweEncrypt, makeParticipantKeys, protocolHeader, registrationCertificate } from '../../src/modules/nhcx/nhcx.logic'
import { NhcxWorker } from '../../src/modules/nhcx/nhcx.worker'
import { createOwner, resetState, startApp, stopApp, TestContext } from './helpers'

// A stand-in for NHCX: the ABDM session, the participant registry and the exchange. Every call is recorded.
type Call = { url: URL; headers: Record<string, string>; body: Record<string, any> | null }
const nhcx = {
  calls: [] as Call[],
  registry: new Map<string, Record<string, unknown>>(),
  exchange: [] as Array<{ status: number; body: unknown }>,
}
const fakeFetch: AbdmFetch = async (input, init) => {
  const url = new URL(String(input))
  const body = init?.body ? JSON.parse(String(init.body)) : null
  nhcx.calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, body })
  if (url.pathname === '/api/hiecm/gateway/v3/sessions') return new Response(JSON.stringify({ accessToken: 'sandbox-token', expiresIn: 1200 }), { status: 202 })
  if (url.pathname.endsWith('/participant/search')) {
    const found = nhcx.registry.get(body?.participant_code)
    return new Response(JSON.stringify({ participants: found ? [found] : [] }), { status: 200 })
  }
  if (url.pathname.startsWith('/hcx/v1/')) {
    const next = nhcx.exchange.shift() ?? { status: 202, body: { timestamp: '20/12/2026 12:00:00:000', result: { protocol_status: 'request.queued' } } }
    return new Response(JSON.stringify(next.body), { status: next.status })
  }
  return new Response(null, { status: 404 })
}
const exchangeCalls = () => nhcx.calls.filter((call) => call.url.pathname.startsWith('/hcx/v1/'))

const ENV = { ABDM_CLIENT_ID: 'SBX_TEST_CLIENT', ABDM_CLIENT_SECRET: 'sandbox-secret', ABDM_SECRET_KEY: Buffer.alloc(32, 9).toString('base64'), ABDM_WORKER: 'false', PUBLIC_API_URL: 'https://api.clinic.test' }
const FACILITY = 'IN2810014366'
const OUR_CODE = '1000004446@hcx'
// NHCX's sandbox test payer.
const PAYER = '1000003538@hcx'
const payerKeys = makeParticipantKeys('payer')
const payerPrivate = createPrivateKey(payerKeys.privateKeyPem)

let ctx: TestContext
let worker: NhcxWorker
let messages: NhcxMessagesService

beforeAll(async () => {
  ctx = await startApp([{ provide: ABDM_FETCH, useValue: fakeFetch }], ENV)
  worker = ctx.app.get(NhcxWorker)
  messages = ctx.app.get(NhcxMessagesService)
})
afterAll(async () => {
  await stopApp(ctx)
})
beforeEach(async () => {
  await resetState(ctx)
  nhcx.calls.length = 0
  nhcx.exchange.length = 0
  nhcx.registry.clear()
  nhcx.registry.set(PAYER, { participant_code: PAYER, participant_name: 'Sandbox Payer', status: 'Active', endpoint_url: 'https://payer.example/hcx', encryption_cert: registrationCertificate(payerKeys.certificatePem), roles: ['payor'] })
  ctx.app.get(AbdmGateway).invalidate()
})

async function clinic({ facility = true, email = undefined as string | undefined } = {}) {
  const { browser, orgId } = await createOwner(ctx, email)
  const owner = {
    get: (url: string) => browser.get(url).set('X-Org-Id', orgId),
    post: (url: string) => browser.post(url).set('X-Org-Id', orgId),
    put: (url: string) => browser.put(url).set('X-Org-Id', orgId),
  }
  const branchId = (await owner.get('/v1/branches').expect(200)).body.data[0].id as string
  if (facility) await owner.put(`/v1/abdm/facilities/${branchId}`).send({ facilityId: FACILITY, hipEnabled: false, hiuEnabled: true }).expect(200)
  const membership = await ctx.prisma.membership.findFirstOrThrow({ where: { orgId }, select: { userId: true } })
  return { owner, orgId, branchId, userId: membership.userId }
}
type Clinic = Awaited<ReturnType<typeof clinic>>

// A branch set up as NHCX shows it: key made, code entered, and the registry holding our certificate.
async function participant(c: Clinic) {
  const made = (await c.owner.post(`/v1/nhcx/branches/${c.branchId}/key`).send({}).expect(201)).body.data
  await c.owner.put(`/v1/nhcx/branches/${c.branchId}/code`).send({ code: OUR_CODE }).expect(200)
  nhcx.registry.set(OUR_CODE, { participant_code: OUR_CODE, status: 'Active', endpoint_url: 'https://api.clinic.test/nhcx', encryption_cert: made.encryptionCert })
  const pem = Buffer.from(made.encryptionCert, 'base64').toString('utf8')
  return { ...made, publicKey: new X509Certificate(pem).publicKey }
}

const BUNDLE = { resourceType: 'Bundle', type: 'collection', entry: [{ resource: { resourceType: 'Claim', use: 'claim' } }] }
const send = (c: Clinic, overrides: Record<string, unknown> = {}) =>
  messages.enqueue({ orgId: c.orgId, branchId: c.branchId, action: 'claim/submit', recipientCode: PAYER, status: 'request.initiated', workflowId: '15', abhaNumber: '91123456789012', payload: BUNDLE, createdById: c.userId, ...overrides })

// The payer's answer, delivered by the exchange to our endpoint.
const deliver = (action: string, body: unknown) => request(ctx.app.getHttpServer()).post(`/nhcx/v1/${action}`).send(body as object)
const answer = (key: ReturnType<typeof createPrivateKey> | X509Certificate['publicKey'], correlationId: string, payload: unknown, extra: Record<string, unknown> = {}) =>
  ({ payload: jweEncrypt({ ...protocolHeader({ sender: PAYER, recipient: OUR_CODE, status: 'response.complete', correlationId }), ...extra }, JSON.stringify(payload), key as never) })

describe('setting up a branch as an NHCX participant', () => {
  it('needs the branch’s HFR ID, makes a key and certificate once, and checks the registry', async () => {
    const without = await clinic({ facility: false, email: 'owner@nohfr.test' })
    expect((await without.owner.post(`/v1/nhcx/branches/${without.branchId}/key`).send({}).expect(422)).body.error.code).toBe('FACILITY_REQUIRED')

    const c = await clinic()
    const made = (await c.owner.post(`/v1/nhcx/branches/${c.branchId}/key`).send({}).expect(201)).body.data
    expect(made).toMatchObject({ facilityId: FACILITY, participantCode: null, certificateExpiresAt: expect.any(String) })
    expect(made.encryptionCert.startsWith('LS0tLS1CRUdJTi')).toBe(true)
    expect(made).not.toHaveProperty('privateKey')
    const stored = await ctx.prisma.nhcxParticipant.findUniqueOrThrow({ where: { branchId: c.branchId } })
    expect(stored.privateKey.startsWith('v1.')).toBe(true)
    expect(stored.privateKey).not.toContain('PRIVATE KEY')

    expect((await c.owner.post(`/v1/nhcx/branches/${c.branchId}/key`).send({}).expect(409)).body.error.code).toBe('NHCX_KEY_EXISTS')
    const certificate = await c.owner.get(`/v1/nhcx/branches/${c.branchId}/certificate`).expect(200)
    expect(certificate.text).toContain('BEGIN CERTIFICATE')
    expect(certificate.text).not.toContain('PRIVATE')

    const status = (await c.owner.get('/v1/nhcx').expect(200)).body.data
    expect(status).toMatchObject({ configured: true, endpointUrl: 'https://api.clinic.test/nhcx', branches: [expect.objectContaining({ id: c.branchId, facilityId: FACILITY, participant: expect.objectContaining({ participantCode: null }) })] })

    expect((await c.owner.post(`/v1/nhcx/branches/${c.branchId}/check`).expect(422)).body.error.code).toBe('PARTICIPANT_CODE_REQUIRED')
    expect((await c.owner.put(`/v1/nhcx/branches/${c.branchId}/code`).send({ code: 'not a code' }).expect(422)).body.error.code).toBe('INVALID_PARTICIPANT_CODE')
    await c.owner.put(`/v1/nhcx/branches/${c.branchId}/code`).send({ code: OUR_CODE }).expect(200)

    // Not yet in the registry, then registered with our certificate, then with someone else's.
    expect((await c.owner.post(`/v1/nhcx/branches/${c.branchId}/check`).expect(200)).body.data).toMatchObject({ registryStatus: 'not_found', lastError: expect.any(String) })
    nhcx.registry.set(OUR_CODE, { participant_code: OUR_CODE, status: 'Active', endpoint_url: 'https://api.clinic.test/nhcx', encryption_cert: made.encryptionCert })
    expect((await c.owner.post(`/v1/nhcx/branches/${c.branchId}/check`).expect(200)).body.data).toMatchObject({ registryStatus: 'Active', registryEndpoint: 'https://api.clinic.test/nhcx', registryCertMatches: true, lastError: null })
    nhcx.registry.set(OUR_CODE, { participant_code: OUR_CODE, status: 'Active', encryption_cert: registrationCertificate(payerKeys.certificatePem) })
    expect((await c.owner.post(`/v1/nhcx/branches/${c.branchId}/check`).expect(200)).body.data.registryCertMatches).toBe(false)
    const search = nhcx.calls.find((call) => call.url.pathname.endsWith('/participant/search'))!
    expect(search.url.href).toBe('https://apisbx.abdm.gov.in/pmjay/sbxhcx/participanthcxservice/participant/search')
    expect(search.headers.bearer_auth).toBe('Bearer sandbox-token')

    // Replacing the key is deliberate and clears what the registry said about the old certificate.
    const replaced = (await c.owner.post(`/v1/nhcx/branches/${c.branchId}/key`).send({ replace: true }).expect(201)).body.data
    expect(replaced.encryptionCert).not.toBe(made.encryptionCert)
    expect(replaced).toMatchObject({ participantCode: OUR_CODE, registryCertMatches: null })
    const audit = await ctx.prisma.auditLog.findMany({ where: { orgId: c.orgId, action: { startsWith: 'nhcx.' } }, select: { action: true } })
    expect(audit.map((entry) => entry.action)).toEqual(expect.arrayContaining(['nhcx.key.created', 'nhcx.participant.code_set', 'nhcx.participant.checked', 'nhcx.key.replaced']))
  })

  it('keeps each insurer’s participant code, once per clinic', async () => {
    const c = await clinic()
    const [insurer, tpa] = await Promise.all([
      ctx.prisma.insurancePartner.create({ data: { orgId: c.orgId, name: 'Sandbox Insurance', type: 'insurer' } }),
      ctx.prisma.insurancePartner.create({ data: { orgId: c.orgId, name: 'Sandbox TPA', type: 'tpa' } }),
    ])
    expect((await c.owner.put(`/v1/nhcx/partners/${insurer.id}/code`).send({ code: PAYER }).expect(200)).body.data).toMatchObject({ nhcxCode: PAYER })
    expect((await c.owner.put(`/v1/nhcx/partners/${tpa.id}/code`).send({ code: PAYER }).expect(409)).body.error.code).toBe('PARTICIPANT_CODE_IN_USE')
    expect((await c.owner.put(`/v1/nhcx/partners/${tpa.id}/code`).send({ code: '<b>' }).expect(422)).body.error.code).toBe('INVALID_PARTICIPANT_CODE')
    await c.owner.put(`/v1/nhcx/partners/${insurer.id}/code`).send({ code: '' }).expect(200)
    expect((await ctx.prisma.insurancePartner.findUniqueOrThrow({ where: { id: insurer.id } })).nhcxCode).toBeNull()
    // Another clinic's partner is not found.
    const other = await clinic({ facility: false, email: 'owner@other.test' })
    await other.owner.put(`/v1/nhcx/partners/${tpa.id}/code`).send({ code: '1000009999@hcx' }).expect(404)
  })
})

describe('sending through the exchange', () => {
  it('encrypts each message for the recipient’s registered certificate, with the protocol header', async () => {
    const c = await clinic()
    await participant(c)
    const queued = await send(c)
    expect(queued).toMatchObject({ status: 'queued', direction: 'outgoing', action: 'claim/submit', senderCode: OUR_CODE, recipientCode: PAYER })
    expect(queued.correlationId).toBe(queued.apiCallId)
    await worker.runOnce()

    const [call] = exchangeCalls()
    expect(call!.url.href).toBe('https://apisbx.abdm.gov.in/hcx/v1/claim/submit')
    expect(call!.headers.bearer_auth).toBe('Bearer sandbox-token')
    expect(Object.keys(call!.body!)).toEqual(['payload'])
    const opened = jweDecrypt(call!.body!.payload, payerPrivate)
    expect(JSON.parse(opened.plaintext)).toEqual(BUNDLE)
    expect(opened.header).toMatchObject({
      alg: 'RSA-OAEP-256',
      enc: 'A256GCM',
      'x-hcx-sender_code': OUR_CODE,
      'x-hcx-recipient_code': PAYER,
      'x-hcx-api_call_id': queued.apiCallId,
      'x-hcx-correlation_id': queued.apiCallId,
      'x-hcx-status': 'request.initiated',
      'x-hcx-workflow_id': '15',
      'x-hcx-ben-abha-id': '91-1234-5678-9012',
      'x-hcx-timestamp': expect.stringMatching(/\+05:30$/),
    })
    expect(await ctx.prisma.nhcxMessage.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: 'accepted', httpStatus: 202, attempts: 1 })
  })

  it('retries what may succeed later, and stops on a refusal or an unregistered recipient', async () => {
    const c = await clinic()
    await participant(c)
    nhcx.exchange.push({ status: 503, body: { error: { code: 'SERVICE_DOWN', message: 'Try later' } } })
    const later = await send(c)
    await worker.runOnce()
    expect(await ctx.prisma.nhcxMessage.findUniqueOrThrow({ where: { id: later.id } })).toMatchObject({ status: 'queued', errorCode: 'SERVICE_DOWN' })

    nhcx.exchange.push({ status: 400, body: { error: { code: 'NHCX-1005', message: 'Header missing' } } })
    const refused = await send(c)
    await worker.runOnce()
    expect(await ctx.prisma.nhcxMessage.findUniqueOrThrow({ where: { id: refused.id } })).toMatchObject({ status: 'failed', errorCode: 'NHCX-1005', errorMessage: 'Header missing' })

    // A 202 whose receipt reports an error is still a refusal.
    nhcx.exchange.push({ status: 202, body: { result: { protocol_status: 'request.error' }, error: { code: 'NHCX-1003', message: 'Recipient not registered' } } })
    const receiptError = await send(c)
    await worker.runOnce()
    expect(await ctx.prisma.nhcxMessage.findUniqueOrThrow({ where: { id: receiptError.id } })).toMatchObject({ status: 'failed', errorCode: 'NHCX-1003' })

    const unknown = await send(c, { recipientCode: '1000000000@hcx' })
    await worker.runOnce()
    expect(await ctx.prisma.nhcxMessage.findUniqueOrThrow({ where: { id: unknown.id } })).toMatchObject({ status: 'failed', errorCode: 'RECIPIENT_NOT_REGISTERED' })

    // A failed message can be sent again, with the same header.
    const retried = (await c.owner.post(`/v1/nhcx/messages/${refused.id}/retry`).expect(200)).body.data
    expect(retried).toMatchObject({ status: 'queued', apiCallId: refused.apiCallId })
    await c.owner.post(`/v1/nhcx/messages/${later.id}/retry`).expect(409)
  })

  it('refuses to queue for a branch without a participant code', async () => {
    const c = await clinic()
    await c.owner.post(`/v1/nhcx/branches/${c.branchId}/key`).send({}).expect(201)
    await expect(send(c)).rejects.toMatchObject({ code: 'PARTICIPANT_CODE_REQUIRED' })
  })

  it('asks the exchange where a message is, by its api_call_id', async () => {
    const c = await clinic()
    await participant(c)
    const queued = await send(c)
    await worker.runOnce()
    const check = (await c.owner.post(`/v1/nhcx/messages/${queued.id}/status-check`).expect(201)).body.data
    expect(check).toMatchObject({ action: 'status', correlationId: queued.apiCallId, recipientCode: PAYER })
    await worker.runOnce()
    const call = exchangeCalls().at(-1)!
    expect(call.url.pathname).toBe('/hcx/v1/status')
    const opened = jweDecrypt(call.body!.payload, payerPrivate)
    expect(opened).toMatchObject({ plaintext: '', header: { 'x-hcx-correlation_id': queued.apiCallId, 'x-hcx-status': 'request.initiated' } })
  })
})

describe('receiving from the exchange', () => {
  it('decrypts and keeps an answer to our message, receipts it, and keeps a redelivery once', async () => {
    const c = await clinic()
    const ours = await participant(c)
    const queued = await send(c)
    await worker.runOnce()

    const body = answer(ours.publicKey, queued.correlationId, { resourceType: 'Bundle', type: 'collection', entry: [] })
    const receipt = (await deliver('claim/on_submit', body).expect(202)).body
    expect(receipt).toMatchObject({ correlation_id: queued.correlationId, result: { sender_code: PAYER, recipient_code: OUR_CODE, entity_type: 'claim', protocol_status: 'request.queued' } })
    await deliver('claim/on_submit', body).expect(202)
    const stored = await ctx.prisma.nhcxMessage.findMany({ where: { direction: 'incoming' } })
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ orgId: c.orgId, branchId: c.branchId, action: 'claim/on_submit', senderCode: PAYER, status: 'received', protocolStatus: 'response.complete' })
    expect(stored[0]!.payload).not.toContain('Bundle')

    // This message was not about a claim of the clinic's, so acting on the answer changes nothing.
    await worker.runOnce()
    expect((await ctx.prisma.nhcxMessage.findUniqueOrThrow({ where: { id: stored[0]!.id } })).status).toBe('processed')
  })

  it('refuses what is not for us, not readable, or not an answer to anything we sent', async () => {
    const c = await clinic()
    const ours = await participant(c)
    const queued = await send(c)
    await worker.runOnce()

    expect((await deliver('claim/submit', answer(ours.publicKey, queued.correlationId, {})).expect(404)).body.error.code).toBe('ERR_INVALID_ACTION')
    expect((await deliver('claim/on_submit', { payload: 'not-a-jwe' }).expect(400)).body.error.code).toBe('ERR_INVALID_PAYLOAD')
    const missing = { payload: jweEncrypt({ 'x-hcx-sender_code': PAYER, 'x-hcx-recipient_code': OUR_CODE }, '{}', ours.publicKey) }
    expect((await deliver('claim/on_submit', missing).expect(400)).body.error.code).toBe('ERR_MANDATORY_HEADER_MISSING')
    const elsewhere = { payload: jweEncrypt(protocolHeader({ sender: PAYER, recipient: '1000000001@hcx', status: 'response.complete', correlationId: queued.correlationId }), '{}', ours.publicKey) }
    expect((await deliver('claim/on_submit', elsewhere).expect(404)).body.error.code).toBe('ERR_INVALID_RECIPIENT')
    // Encrypted for some other key.
    expect((await deliver('claim/on_submit', answer(new X509Certificate(payerKeys.certificatePem).publicKey, queued.correlationId, {})).expect(400)).body.error.code).toBe('ERR_INVALID_ENCRYPTION')
    expect((await deliver('claim/on_submit', answer(ours.publicKey, '0b8a2a54-0000-4000-8000-000000000000', {})).expect(400)).body.error.code).toBe('ERR_INVALID_CORRELATION_ID')
    // An answer to a claim must come from the payer it was sent to, and be about a claim.
    expect((await deliver('preauth/on_submit', answer(ours.publicKey, queued.correlationId, {})).expect(400)).body.error.code).toBe('ERR_INVALID_CORRELATION_ID')
    expect(await ctx.prisma.nhcxMessage.count({ where: { direction: 'incoming' } })).toBe(0)
  })

  it('records a protocol error on the message it is about', async () => {
    const c = await clinic()
    const ours = await participant(c)
    const queued = await send(c)
    await worker.runOnce()
    const error = { payload: jweEncrypt(protocolHeader({ sender: PAYER, recipient: OUR_CODE, status: 'response.error', correlationId: queued.correlationId, error: { code: 'PAYR-1027', message: 'Claim.item needs an element id' } }), '', ours.publicKey) }
    await deliver('error', error).expect(202)
    await worker.runOnce()
    expect(await ctx.prisma.nhcxMessage.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: 'failed', protocolStatus: 'response.error', errorCode: 'PAYR-1027', errorMessage: 'Claim.item needs an element id' })
    const log = (await c.owner.get(`/v1/nhcx/messages`).expect(200)).body.data
    expect(log.map((row: { action: string; status: string }) => `${row.action}:${row.status}`)).toEqual(['error:processed', 'claim/submit:failed'])
  })
})
