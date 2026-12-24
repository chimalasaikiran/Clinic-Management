import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AbdmWorker } from '../../src/modules/abdm/abdm.worker'
import { ABDM_FETCH, AbdmFetch, AbdmGateway } from '../../src/modules/abdm/gateway.client'
import { AbdmTransactionsService } from '../../src/modules/abdm/transactions.service'
import { Browser, createOwner, PASSWORD, resetState, signIn, startApp, stopApp, TestContext } from './helpers'

// A stand-in for the ABDM sandbox gateway. Sessions are always granted unless a test refuses them; every other path
// answers from a per-test script. Every call is recorded, headers included.
const gateway = {
  refuseSessions: false,
  script: {} as Record<string, Array<{ status: number; body?: unknown }>>,
  calls: [] as Array<{ path: string; method: string; headers: Record<string, string>; body: unknown }>,
}
const fakeFetch: AbdmFetch = async (input, init) => {
  const path = new URL(String(input)).pathname
  gateway.calls.push({ path, method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null })
  if (path === '/api/hiecm/gateway/v3/sessions') {
    return gateway.refuseSessions
      ? new Response(JSON.stringify({ code: '900901', message: 'Invalid Credentials' }), { status: 401 })
      : new Response(JSON.stringify({ accessToken: 'sandbox-token', expiresIn: 1200 }), { status: 202 })
  }
  const next = gateway.script[path]?.shift()
  if (!next) return new Response(null, { status: 500 })
  return new Response(next.body === undefined ? null : JSON.stringify(next.body), { status: next.status })
}

const ABDM_ENV = { ABDM_CLIENT_ID: 'SBX_TEST_CLIENT', ABDM_CLIENT_SECRET: 'sandbox-secret', ABDM_SECRET_KEY: Buffer.alloc(32, 3).toString('base64'), ABDM_WORKER: 'false' }
const FACILITY = 'IN2810014366'
const OTHER_FACILITY = 'IN2910000001'

let ctx: TestContext
let worker: AbdmWorker
let transactions: AbdmTransactionsService

beforeAll(async () => {
  ctx = await startApp([{ provide: ABDM_FETCH, useValue: fakeFetch }], ABDM_ENV)
  worker = ctx.app.get(AbdmWorker)
  transactions = ctx.app.get(AbdmTransactionsService)
})
afterAll(async () => {
  await stopApp(ctx)
})
beforeEach(async () => {
  await resetState(ctx)
  gateway.refuseSessions = false
  gateway.script = {}
  gateway.calls.length = 0
  ctx.app.get(AbdmGateway).invalidate()
})

async function clinic(email?: string) {
  const { browser, orgId } = await createOwner(ctx, email)
  const as = (b: Browser) => ({
    get: (url: string) => b.get(url).set('X-Org-Id', orgId),
    post: (url: string) => b.post(url).set('X-Org-Id', orgId),
    put: (url: string) => b.put(url).set('X-Org-Id', orgId),
    delete: (url: string) => b.delete(url).set('X-Org-Id', orgId),
  })
  const owner = as(browser)
  const branchId = (await owner.get('/v1/branches').expect(200)).body.data[0].id as string
  return { owner, orgId, branchId, as }
}

async function member(c: Awaited<ReturnType<typeof clinic>>, email: string, role: string) {
  const roles = (await c.owner.get('/v1/roles').expect(200)).body.data as Array<{ id: string; name: string }>
  await c.owner.post('/v1/invitations').send({ email, roleIds: [roles.find((entry) => entry.name === role)!.id] }).expect(201)
  await ctx.browser().post('/v1/invitations/accept-new').send({ token: ctx.mail.lastInvitationToken(email), fullName: 'Kavya Menon', password: PASSWORD }).expect(201)
  const browser = ctx.browser()
  await signIn(browser, email)
  return c.as(browser)
}

// ABDM calling our bridge, as the sandbox would.
const deliver = (path: string, requestId: string, body: object, headers: Record<string, string> = { 'X-HIP-ID': FACILITY }) => {
  let call = ctx.browser().post(`/abdm${path}`).unset('Origin').set('Authorization', 'Bearer sandbox-issued-token').set('REQUEST-ID', requestId).set('TIMESTAMP', new Date().toISOString())
  for (const [name, value] of Object.entries(headers)) call = call.set(name, value)
  return call.send(body)
}
const uuid = () => crypto.randomUUID()

async function withFacility(c: Awaited<ReturnType<typeof clinic>>, facilityId = FACILITY, roles = { hipEnabled: true, hiuEnabled: true }) {
  return (await c.owner.put(`/v1/abdm/facilities/${c.branchId}`).send({ facilityId, ...roles }).expect(200)).body.data
}

describe('ABDM facilities', () => {
  it('registers a branch as an HFR facility, once across all clinics, and only for organisation administrators', async () => {
    const c = await clinic()
    const status = (await c.owner.get('/v1/abdm').expect(200)).body.data
    expect(status.platform).toMatchObject({ configured: true, environment: 'sandbox', bridgeUrl: 'https://api.clinic.test/abdm', encryptionReady: true, productionApproved: false })
    expect(status.milestones.find((m: { id: string }) => m.id === 'M2').status).toBe('partial')
    expect(status.branches[0].facility).toBeNull()

    expect((await c.owner.put(`/v1/abdm/facilities/${c.branchId}`).send({ facilityId: FACILITY, hipEnabled: false, hiuEnabled: false }).expect(422)).body.error.code).toBe('ABDM_ROLE_REQUIRED')
    expect((await c.owner.put(`/v1/abdm/facilities/${c.branchId}`).send({ facilityId: 'IN 28/10', hipEnabled: true, hiuEnabled: false }).expect(400)).body.error.code).toBe('VALIDATION_FAILED')

    const saved = await withFacility(c, ` ${FACILITY} `, { hipEnabled: true, hiuEnabled: false })
    expect(saved.branches[0].facility).toMatchObject({ facilityId: FACILITY, hipEnabled: true, hiuEnabled: false, linkedAsHip: false, lastCheckedAt: null })
    const audit = await ctx.prisma.auditLog.findMany({ where: { orgId: c.orgId, action: { startsWith: 'abdm.' } } })
    expect(audit.map((entry) => entry.action)).toEqual(['abdm.facility.added'])

    const other = await clinic('owner@other.test')
    const taken = await other.owner.put(`/v1/abdm/facilities/${other.branchId}`).send({ facilityId: FACILITY, hipEnabled: true, hiuEnabled: true }).expect(409)
    expect(taken.body.error.code).toBe('ABDM_FACILITY_IN_USE')
    // Another clinic's branch is not reachable through this clinic.
    await c.owner.put(`/v1/abdm/facilities/${other.branchId}`).send({ facilityId: OTHER_FACILITY, hipEnabled: true, hiuEnabled: true }).expect(404)

    const desk = await member(c, 'desk@aura.test', 'Front Desk & Reception')
    await desk.get('/v1/abdm').expect(403)
    await desk.put(`/v1/abdm/facilities/${c.branchId}`).send({ facilityId: OTHER_FACILITY, hipEnabled: true, hiuEnabled: true }).expect(403)
    await desk.get('/v1/abdm/transactions').expect(403)

    await c.owner.delete(`/v1/abdm/facilities/${c.branchId}`).expect(200)
    expect((await c.owner.get('/v1/abdm').expect(200)).body.data.branches[0].facility).toBeNull()
  })

  it('checks the connection live and reads back only this clinic’s facilities', async () => {
    const c = await clinic()
    await withFacility(c)
    gateway.script['/api/hiecm/gateway/v3/bridge-services'] = [{
      status: 200,
      body: {
        bridge: { id: 'bridge-1', name: 'Clinic OS', url: 'https://api.clinic.test/abdm', active: true, blocklisted: false },
        services: [
          { id: FACILITY, name: 'Aura Kondapur', types: ['HIP'], active: true },
          { id: OTHER_FACILITY, name: 'Someone Else Hospital', types: ['HIP', 'HIU'], active: true },
        ],
      },
    }]
    const result = (await c.owner.post('/v1/abdm/check').expect(200)).body.data
    expect(result.gateway).toEqual({ ok: true, errorCode: null, error: null })
    expect(result.bridge).toEqual({ registered: true, urlMatches: true, active: true, blocklisted: false })
    expect(result.status.branches[0].facility).toMatchObject({ abdmName: 'Aura Kondapur', linkedAsHip: true, linkedAsHiu: false, abdmActive: true, lastError: null })
    expect(JSON.stringify(result)).not.toContain('Someone Else')

    const call = gateway.calls.find((entry) => entry.path === '/api/hiecm/gateway/v3/bridge-services')!
    expect(call.headers).toMatchObject({ Authorization: 'Bearer sandbox-token', 'X-CM-ID': 'sbx' })
    const history = (await c.owner.get('/v1/abdm/transactions').expect(200)).body.data
    expect(history.items).toMatchObject([{ operation: 'gateway.bridge-services', status: 'completed', requestId: call.headers['REQUEST-ID'], retryable: false }])
  })

  it('reports refused credentials without pretending to be connected', async () => {
    const c = await clinic()
    gateway.refuseSessions = true
    const result = (await c.owner.post('/v1/abdm/check').expect(200)).body.data
    expect(result.gateway).toMatchObject({ ok: false, errorCode: '900901', error: 'ABDM refused the client ID and secret for this environment.' })
    expect(result.bridge.registered).toBe(false)
    expect((await c.owner.get('/v1/abdm/transactions?status=failed').expect(200)).body.data.items).toHaveLength(1)
  })
})

describe('ABDM bridge', () => {
  it('drops deliveries that fail the checks without storing anything', async () => {
    const c = await clinic()
    await withFacility(c, FACILITY, { hipEnabled: true, hiuEnabled: false })
    const discover = '/api/v3/hip/patient/care-context/discover'

    const noToken = await ctx.browser().post(`/abdm${discover}`).unset('Origin').set('REQUEST-ID', uuid()).set('X-HIP-ID', FACILITY).send({})
    expect(noToken.status).toBe(401)
    expect((await deliver(discover, uuid(), {}, { 'X-HIP-ID': OTHER_FACILITY })).body.error.code).toBe('CALLBACK_NOT_OURS')
    // The facility is not an HIU here.
    expect((await deliver('/api/v3/hiu/consent/request/notify', uuid(), {}, { 'X-HIU-ID': FACILITY })).body.error.code).toBe('CALLBACK_NOT_OURS')
    // An answer to a call we never made.
    expect((await deliver('/api/v3/hip/token/on-generate-token', uuid(), { response: { requestId: uuid() } })).body.error.code).toBe('CALLBACK_UNMATCHED')

    expect(await ctx.prisma.abdmCallback.count()).toBe(0)
  })

  it('stores a callback once, with its body encrypted, and processes it', async () => {
    const c = await clinic()
    await withFacility(c)
    const requestId = uuid()
    // Every documented path has a handler since phase D. This notification names a request that is not ours, so the
    // handler only logs it; the callback itself is kept like any other.
    const body = { notification: { status: 'GRANTED', consentRequestId: uuid(), consentArtefacts: [{ id: uuid() }], patient: { id: 'sbx-test-patient@sbx' } } }
    await deliver('/api/v3/hiu/consent/request/notify', requestId, body, { 'X-HIU-ID': FACILITY }).expect(202)
    await deliver('/api/v3/hiu/consent/request/notify', requestId, body, { 'X-HIU-ID': FACILITY }).expect(202)

    const rows = await ctx.prisma.abdmCallback.findMany()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ orgId: c.orgId, branchId: c.branchId, facilityId: FACILITY, status: 'received' })
    expect(rows[0]!.body).not.toContain('sbx-test-patient')
    expect(rows[0]!.headerNames).toEqual(expect.arrayContaining(['authorization', 'request-id', 'x-hiu-id']))

    expect(await worker.runOnce()).toEqual({ sent: 0, callbacks: 1 })
    const listed = (await c.owner.get('/v1/abdm/callbacks').expect(200)).body.data
    expect(listed.items).toMatchObject([{ path: '/api/v3/hiu/consent/request/notify', status: 'processed', bodyKept: true }])
    expect(JSON.stringify(listed)).not.toContain('sbx-test-patient')

    const opened = (await c.owner.get(`/v1/abdm/callbacks/${rows[0]!.id}/body`).expect(200)).body.data
    expect(opened.body).toEqual(body)
    expect(await ctx.prisma.auditLog.count({ where: { action: 'abdm.callback.viewed', entityId: rows[0]!.id } })).toBe(1)
    expect((await c.owner.get('/v1/abdm').expect(200)).body.data.counts.callbacksUnhandled).toBe(0)
  })
})

describe('ABDM calls', () => {
  const LINK_TOKEN = '/api/hiecm/v3/token/generate-token'
  const queue = (orgId: string) =>
    transactions.enqueue({ orgId, facilityId: FACILITY, operation: 'hip.link.generate-token', method: 'POST', path: LINK_TOKEN, body: { abhaAddress: 'sbx-test-patient@sbx' }, headers: { 'X-HIP-ID': FACILITY } })

  it('sends a queued call under its own REQUEST-ID and completes it when ABDM answers', async () => {
    const c = await clinic()
    await withFacility(c)
    const queued = await queue(c.orgId)
    expect((await ctx.prisma.abdmTransaction.findUniqueOrThrow({ where: { id: queued.id } })).payload).not.toContain('sbx-test-patient')

    gateway.script[LINK_TOKEN] = [{ status: 202 }]
    expect(await worker.runOnce()).toEqual({ sent: 1, callbacks: 0 })
    const sent = gateway.calls.find((entry) => entry.path === LINK_TOKEN)!
    expect(sent.headers).toMatchObject({ 'REQUEST-ID': queued.requestId, 'X-HIP-ID': FACILITY, Authorization: 'Bearer sandbox-token' })
    expect(sent.body).toEqual({ abhaAddress: 'sbx-test-patient@sbx' })
    expect(await ctx.prisma.abdmTransaction.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: 'accepted', httpStatus: 202, attempts: 1 })

    await deliver('/api/v3/hip/token/on-generate-token', uuid(), { abhaAddress: 'sbx-test-patient@sbx', linkToken: 'link-token', response: { requestId: queued.requestId } }).expect(202)
    const done = await ctx.prisma.abdmTransaction.findUniqueOrThrow({ where: { id: queued.id }, include: { callbacks: true } })
    expect(done).toMatchObject({ status: 'completed' })
    expect(done.callbacks).toHaveLength(1)
    // A second answer to the same call is not ours to act on.
    expect((await deliver('/api/v3/hip/token/on-generate-token', uuid(), { response: { requestId: queued.requestId } })).body.error.code).toBe('CALLBACK_UNMATCHED')
  })

  it('records an answer that carries an error as a failure', async () => {
    const c = await clinic()
    await withFacility(c)
    const queued = await queue(c.orgId)
    gateway.script[LINK_TOKEN] = [{ status: 202 }]
    await worker.runOnce()
    await deliver('/api/v3/hip/token/on-generate-token', uuid(), { error: { code: 'ABDM-1038: ', message: 'ABHA address does not match' }, response: { requestId: queued.requestId } }).expect(202)
    expect(await ctx.prisma.abdmTransaction.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: 'failed', errorCode: 'ABDM-1038', errorMessage: 'ABHA address does not match' })
  })

  it('retries what ABDM did not handle, stops on a refusal, and lets a person send it again under a new id', async () => {
    const c = await clinic()
    await withFacility(c)
    const queued = await queue(c.orgId)

    gateway.script[LINK_TOKEN] = [{ status: 503 }, { status: 400, body: { error: { code: 'ABDM-1017', message: 'Invalid request' } } }, { status: 202 }]
    await worker.runOnce()
    const waiting = await ctx.prisma.abdmTransaction.findUniqueOrThrow({ where: { id: queued.id } })
    expect(waiting).toMatchObject({ status: 'queued', attempts: 1, httpStatus: 503 })
    expect(waiting.nextAttemptAt.getTime()).toBeGreaterThan(Date.now())

    await ctx.prisma.abdmTransaction.update({ where: { id: queued.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } })
    await worker.runOnce()
    expect(await ctx.prisma.abdmTransaction.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: 'failed', attempts: 2, errorCode: 'ABDM-1017' })

    const listed = (await c.owner.get('/v1/abdm/transactions?status=failed').expect(200)).body.data.items
    expect(listed).toMatchObject([{ id: queued.id, retryable: true }])
    const retried = (await c.owner.post(`/v1/abdm/transactions/${queued.id}/retry`).expect(200)).body.data
    expect(retried.requestId).not.toBe(queued.requestId)
    await c.owner.post(`/v1/abdm/transactions/${queued.id}/retry`).expect(422)

    await worker.runOnce()
    expect(gateway.calls.filter((entry) => entry.path === LINK_TOKEN).at(-1)!.headers['REQUEST-ID']).toBe(retried.requestId)
    // A late answer to the earlier attempt is still recognised.
    await deliver('/api/v3/hip/token/on-generate-token', uuid(), { linkToken: 'late', response: { requestId: queued.requestId } }).expect(202)
    expect(await ctx.prisma.abdmTransaction.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: 'completed', previousRequestIds: [queued.requestId] })
    expect(await ctx.prisma.auditLog.count({ where: { action: 'abdm.transaction.retried', entityId: queued.id } })).toBe(1)
  })

  it('marks an accepted call whose answer never came, and never resends an unconfirmed one by itself', async () => {
    const c = await clinic()
    await withFacility(c)
    const queued = await queue(c.orgId)
    gateway.script[LINK_TOKEN] = [{ status: 202 }]
    await worker.runOnce()
    await ctx.prisma.abdmTransaction.update({ where: { id: queued.id }, data: { acceptedAt: new Date(Date.now() - 20 * 60_000) } })
    await worker.runOnce()
    expect(await ctx.prisma.abdmTransaction.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: 'timed_out', errorCode: 'NO_CALLBACK' })
    await worker.runOnce()
    expect(gateway.calls.filter((entry) => entry.path === LINK_TOKEN)).toHaveLength(1)
  })

  it('keeps each clinic’s exchange log to itself and clears bodies after the retention period', async () => {
    const c = await clinic()
    await withFacility(c)
    const queued = await queue(c.orgId)
    gateway.script[LINK_TOKEN] = [{ status: 400 }]
    await worker.runOnce()

    const other = await clinic('owner@other.test')
    expect((await other.owner.get('/v1/abdm/transactions').expect(200)).body.data.items).toEqual([])
    await other.owner.post(`/v1/abdm/transactions/${queued.id}/retry`).expect(404)

    await deliver('/api/v3/hip/patient/care-context/discover', uuid(), { transactionId: uuid() }).expect(202)
    await worker.purge(new Date(Date.now() + 8 * 24 * 60 * 60_000))
    expect((await ctx.prisma.abdmTransaction.findUniqueOrThrow({ where: { id: queued.id } })).payload).toBeNull()
    // Not processed yet, so its body is kept.
    expect((await ctx.prisma.abdmCallback.findFirstOrThrow()).body).not.toBeNull()
    expect((await c.owner.post(`/v1/abdm/transactions/${queued.id}/retry`).expect(422)).body.error.code).toBe('ABDM_BODY_EXPIRED')
  })
})
