import type { INestApplication } from '@nestjs/common'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp } from '../../src/app.factory'
import { loadEnv } from '../../src/config/env'
import { PrismaService } from '../../src/database/prisma.service'
import { abdmSettings } from '../../src/modules/abdm/abdm.config'
import {
  AbdmError, abdmTimestamp, answeredRequestId, CALLBACK_PATHS, callbackError, classifyFailure, errorDetail, inspectCallback, normaliseCode, outboundHeaders, retryAt,
} from '../../src/modules/abdm/abdm.logic'
import { readBridgeServices } from '../../src/modules/abdm/facilities.service'
import { ABDM_FETCH, AbdmGateway, AbdmFetch } from '../../src/modules/abdm/gateway.client'
import { openJson, sealJson } from '../../src/modules/abdm/sealed'

const BASE = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://app:secret@ep-example-pooler.eu-central-1.aws.neon.tech/neondb',
  CORS_ORIGINS: 'http://localhost:5173',
  APP_URL: 'http://localhost:5173',
  TOKEN_PEPPER: 'h'.repeat(40),
}
const KEY = Buffer.alloc(32, 9).toString('base64')
const ABDM = { ABDM_CLIENT_ID: 'SBX_000123', ABDM_CLIENT_SECRET: 'not-a-real-secret', ABDM_SECRET_KEY: KEY, ABDM_WORKER: 'false', PUBLIC_API_URL: 'https://api.clinic.test/' }

describe('ABDM settings', () => {
  it('stays off without credentials and uses the published sandbox hosts by default', () => {
    expect(abdmSettings(loadEnv(BASE))).toMatchObject({ configured: false, environment: 'sandbox', gatewayUrl: 'https://dev.abdm.gov.in', cmId: 'sbx', key: null, bridgeUrl: null })
    expect(abdmSettings(loadEnv({ ...BASE, ...ABDM }))).toMatchObject({ configured: true, bridgeUrl: 'https://api.clinic.test/abdm', retentionDays: 7 })
  })

  it('never defaults production hosts and needs every credential together', () => {
    expect(() => loadEnv({ ...BASE, ABDM_CLIENT_ID: 'x' })).toThrow(/ABDM_CLIENT_SECRET/)
    expect(() => loadEnv({ ...BASE, ABDM_CLIENT_ID: 'x', ABDM_CLIENT_SECRET: 'y' })).toThrow(/ABDM_SECRET_KEY/)
    expect(() => loadEnv({ ...BASE, ...ABDM, ABDM_ENVIRONMENT: 'production' })).toThrow(/ABDM_GATEWAY_URL[\s\S]*ABDM_CM_ID/)
    expect(() => loadEnv({ ...BASE, ...ABDM, ABDM_SECRET_KEY: 'c2hvcnQ=' })).toThrow(/32 random bytes/)
    expect(() => loadEnv({ ...BASE, ...ABDM, ABDM_GATEWAY_URL: 'http://dev.abdm.gov.in' })).toThrow(/https/)
    const production = abdmSettings(loadEnv({ ...BASE, ...ABDM, ABDM_ENVIRONMENT: 'production', ABDM_GATEWAY_URL: 'https://apis.abdm.gov.in/', ABDM_CM_ID: 'abdm' }))
    expect(production).toMatchObject({ gatewayUrl: 'https://apis.abdm.gov.in', cmId: 'abdm' })
  })
})

describe('ABDM call rules', () => {
  it('sends the documented headers with a UTC millisecond timestamp', () => {
    const headers = outboundHeaders({ token: 't0k', requestId: '5f7a1e2c-0000-4000-8000-000000000001', cmId: 'sbx', at: new Date(Date.UTC(2026, 11, 18, 9, 5, 7, 42)), extra: { 'X-HIP-ID': 'IN2810014366' } })
    expect(headers).toMatchObject({ 'REQUEST-ID': '5f7a1e2c-0000-4000-8000-000000000001', TIMESTAMP: '2026-12-18T09:05:07.042Z', 'X-CM-ID': 'sbx', Authorization: 'Bearer t0k', 'X-HIP-ID': 'IN2810014366' })
    expect(outboundHeaders({ token: null, requestId: 'r', cmId: 'sbx' }).Authorization).toBeUndefined()
    expect(abdmTimestamp(new Date(0))).toBe('1970-01-01T00:00:00.000Z')
  })

  it('reads error codes bare or with a separator, from every body shape, and survives empty bodies', () => {
    expect(normaliseCode('ABDM-1001: ')).toBe('ABDM-1001')
    expect(normaliseCode(900901)).toBe('900901')
    expect(normaliseCode('  ')).toBeNull()
    expect(errorDetail({ error: { code: 'ABDM-1056', message: 'Already linked' } })).toEqual({ code: 'ABDM-1056', message: 'Already linked' })
    expect(errorDetail({ code: 'ABDM-1015: ', message: 'Bad grant type' })).toEqual({ code: 'ABDM-1015', message: 'Bad grant type' })
    expect(errorDetail(null)).toEqual({ code: null, message: null })
    expect(errorDetail('<html>Bad gateway</html>')).toEqual({ code: null, message: '<html>Bad gateway</html>' })
  })

  it('separates refused credentials, refused calls and calls worth retrying', () => {
    expect(classifyFailure(401, { code: '900901' })).toMatchObject({ kind: 'auth', code: '900901' })
    expect(classifyFailure(400, { error: { code: 'ABDM-1038' } })).toMatchObject({ kind: 'rejected', code: 'ABDM-1038' })
    expect(classifyFailure(429, null)).toMatchObject({ kind: 'retryable', code: 'HTTP_429' })
    expect(classifyFailure(503, null)).toMatchObject({ kind: 'retryable', message: 'ABDM answered HTTP 503.' })
  })

  it('backs off 1, 4, 9 and 16 minutes, then stops', () => {
    const now = new Date(0)
    expect([1, 2, 3, 4].map((attempts) => retryAt(attempts, now)!.getTime() / 60_000)).toEqual([1, 4, 9, 16])
    expect(retryAt(5, now)).toBeNull()
  })
})

describe('ABDM callbacks', () => {
  const headers = { authorization: 'Bearer abc.def.ghi', requestId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', hipId: 'IN2810014366' }

  it('knows every documented callback path and the role it is for', () => {
    expect(Object.keys(CALLBACK_PATHS)).toHaveLength(15)
    expect(CALLBACK_PATHS['/api/v3/hip/token/on-generate-token']).toBe('hip')
    expect(CALLBACK_PATHS['/api/v3/hiu/consent/request/notify']).toBe('hiu')
  })

  it('refuses unknown paths, missing tokens and missing ids before anything else', () => {
    expect(inspectCallback('/api/v3/anything', headers, {})).toMatchObject({ status: 404 })
    expect(inspectCallback('/api/v3/link/on_carecontext', { ...headers, authorization: undefined }, {})).toMatchObject({ status: 401 })
    expect(inspectCallback('/api/v3/link/on_carecontext', { ...headers, authorization: 'Basic abc' }, {})).toMatchObject({ status: 401 })
    expect(inspectCallback('/api/v3/link/on_carecontext', { ...headers, requestId: undefined }, {})).toMatchObject({ status: 400 })
    expect(inspectCallback('/api/v3/link/on_carecontext', { ...headers, hipId: undefined }, {})).toMatchObject({ status: 400 })
  })

  it('names the facility and the call a delivery answers', () => {
    const body = { response: { requestId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }, abhaAddress: 'test@sbx' }
    expect(inspectCallback('/api/v3/hip/token/on-generate-token', headers, body)).toEqual({ role: 'hip', facilityId: 'IN2810014366', requestId: headers.requestId, answers: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' })
    // A request (not an answer) carries no response.requestId.
    expect(inspectCallback('/api/v3/hip/patient/care-context/discover', headers, { transactionId: 'x' })).toMatchObject({ answers: null })
    // The other facility header is accepted when the documented one is absent.
    expect(inspectCallback('/api/v3/hip/patient/share', { ...headers, hipId: undefined, hiuId: 'IN2810014366' }, {})).toMatchObject({ role: 'hip', facilityId: 'IN2810014366' })
    expect(answeredRequestId({ response: { requestId: 'short' } })).toBeNull()
  })

  it('reads an error carried by an answer', () => {
    expect(callbackError({ error: { code: 'ABDM-1026', message: 'Invalid link token' } })).toEqual({ code: 'ABDM-1026', message: 'Invalid link token' })
    expect(callbackError({ linkToken: 'x' })).toBeNull()
  })
})

describe('bodies at rest', () => {
  it('round-trips and refuses a tampered or wrongly keyed value', () => {
    const key = Buffer.alloc(32, 1)
    const sealed = sealJson(key, { abhaAddress: 'test@sbx', nested: [1, 2] })
    expect(sealed).toMatch(/^v1\./)
    expect(sealed).not.toContain('test@sbx')
    expect(openJson(key, sealed)).toEqual({ abhaAddress: 'test@sbx', nested: [1, 2] })
    expect(() => openJson(Buffer.alloc(32, 2), sealed)).toThrow()
    const parts = sealed.split('.')
    parts[3] = Buffer.from('tampered').toString('base64url')
    expect(() => openJson(key, parts.join('.'))).toThrow()
  })
})

describe('bridge services', () => {
  it('reads the bridge and the services linked to it, ignoring malformed entries', () => {
    const body = {
      bridge: { id: 'b1', name: 'Clinic OS', url: 'https://api.clinic.test/abdm', active: true, blocklisted: false },
      services: [{ id: 'IN2810014366', name: 'Aura Kondapur', types: ['hip', 'HIU'], active: true }, { name: 'no id' }, 'junk'],
    }
    expect(readBridgeServices(body)).toEqual({
      bridge: { url: 'https://api.clinic.test/abdm', active: true, blocklisted: false },
      services: [{ id: 'IN2810014366', name: 'Aura Kondapur', types: ['HIP', 'HIU'], active: true }],
    })
    expect(readBridgeServices(null)).toEqual({ bridge: null, services: [] })
  })
})

// A scripted ABDM gateway: each call takes the next answer for its path.
function fakeGateway(script: Record<string, Array<{ status: number; body?: unknown } | Error>>) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchFn: AbdmFetch = async (input, init) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    const path = new URL(url).pathname
    const next = script[path]?.shift()
    if (!next) throw new Error(`No scripted answer for ${path}`)
    if (next instanceof Error) throw next
    return new Response(next.body === undefined ? null : JSON.stringify(next.body), { status: next.status })
  }
  return { fetchFn, calls }
}

const SESSIONS = '/api/hiecm/gateway/v3/sessions'
const SERVICES = '/api/hiecm/gateway/v3/bridge-services'
const session = (expiresIn = 1200, token = 'gateway-token') => ({ status: 202, body: { accessToken: token, expiresIn, refreshExpiresIn: 1800, tokenType: 'bearer' } })

describe('ABDM gateway client', () => {
  const gatewayWith = (script: Parameters<typeof fakeGateway>[0]) => {
    const fake = fakeGateway(script)
    return { gateway: new AbdmGateway(loadEnv({ ...BASE, ...ABDM }), fake.fetchFn), calls: fake.calls }
  }

  it('opens one session, keeps it until shortly before it expires, and shares it between concurrent calls', async () => {
    const { gateway, calls } = gatewayWith({ [SESSIONS]: [session(1200)], [SERVICES]: [{ status: 200, body: {} }, { status: 200, body: {} }] })
    await Promise.all([gateway.send({ method: 'GET', path: SERVICES }), gateway.send({ method: 'GET', path: SERVICES })])
    expect(calls.filter((call) => call.url.endsWith(SESSIONS))).toHaveLength(1)
    const sessionCall = calls.find((call) => call.url.endsWith(SESSIONS))!
    expect(JSON.parse(String(sessionCall.init.body))).toEqual({ clientId: 'SBX_000123', clientSecret: 'not-a-real-secret', grantType: 'client_credentials' })
    const headers = calls.find((call) => call.url.endsWith(SERVICES))!.init.headers as Record<string, string>
    expect(headers).toMatchObject({ Authorization: 'Bearer gateway-token', 'X-CM-ID': 'sbx' })
    expect(headers['REQUEST-ID']).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers.TIMESTAMP).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
  })

  it('renews a session ABDM ended early, once', async () => {
    const { gateway, calls } = gatewayWith({ [SESSIONS]: [session(1200, 'first'), session(1200, 'second')], [SERVICES]: [{ status: 401 }, { status: 200, body: {} }] })
    await gateway.send({ method: 'GET', path: SERVICES })
    const sent = calls.filter((call) => call.url.endsWith(SERVICES)).map((call) => (call.init.headers as Record<string, string>).Authorization)
    expect(sent).toEqual(['Bearer first', 'Bearer second'])
  })

  it('reports refused credentials without retrying them', async () => {
    const { gateway, calls } = gatewayWith({ [SESSIONS]: [{ status: 401, body: { code: '900901', message: 'Invalid credentials' } }] })
    await expect(gateway.send({ method: 'GET', path: SERVICES })).rejects.toMatchObject({ kind: 'auth', code: '900901' })
    expect(calls).toHaveLength(1)
  })

  it('treats a timeout as unknown and a failed connection as retryable', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    const one = gatewayWith({ [SESSIONS]: [session()], [SERVICES]: [timeout] })
    await expect(one.gateway.send({ method: 'GET', path: SERVICES })).rejects.toMatchObject({ kind: 'unknown', code: 'TIMEOUT' })
    const two = gatewayWith({ [SESSIONS]: [session()], [SERVICES]: [new TypeError('fetch failed')] })
    await expect(two.gateway.send({ method: 'GET', path: SERVICES })).rejects.toMatchObject({ kind: 'retryable', code: 'NETWORK' })
  })

  it('refuses to call ABDM when it is not configured', async () => {
    const gateway = new AbdmGateway(loadEnv(BASE), fakeGateway({}).fetchFn)
    await expect(gateway.send({ method: 'GET', path: SERVICES })).rejects.toBeInstanceOf(AbdmError)
    await expect(gateway.send({ method: 'GET', path: SERVICES })).rejects.toMatchObject({ code: 'ABDM_NOT_CONFIGURED' })
  })
})

// The bridge over the whole HTTP stack, with the database replaced by a stub that answers nothing: every refusal
// checked here is decided before any query runs.
describe('ABDM bridge over HTTP', () => {
  const unreachableDatabase = {
    isReachable: async () => false,
    $queryRaw: async () => {
      throw new Error('no database in unit tests')
    },
    $disconnect: async () => undefined,
    onApplicationShutdown: async () => undefined,
  }
  let configured: INestApplication
  let unconfigured: INestApplication

  beforeAll(async () => {
    configured = await createTestApp(loadEnv({ ...BASE, ...ABDM }), [{ provide: PrismaService, useValue: unreachableDatabase }, { provide: ABDM_FETCH, useValue: fakeGateway({}).fetchFn }])
    unconfigured = await createTestApp(loadEnv(BASE), [{ provide: PrismaService, useValue: unreachableDatabase }])
  })
  afterAll(async () => {
    await configured?.close()
    await unconfigured?.close()
  })

  const deliver = (app: INestApplication, path: string) =>
    request(app.getHttpServer()).post(`/abdm${path}`).set('REQUEST-ID', '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d').set('X-HIP-ID', 'IN2810014366')

  it('is closed while ABDM is not connected', async () => {
    const response = await deliver(unconfigured, '/api/v3/link/on_carecontext').set('Authorization', 'Bearer x').send({})
    expect(response.status).toBe(503)
    expect(response.body.error.code).toBe('ABDM_NOT_CONFIGURED')
  })

  it('refuses a delivery without a bearer token, and unknown paths', async () => {
    expect((await deliver(configured, '/api/v3/link/on_carecontext').send({})).body.error.code).toBe('CALLBACK_UNAUTHENTICATED')
    expect((await deliver(configured, '/api/v3/hip/whatever').set('Authorization', 'Bearer x').send({})).status).toBe(404)
  })

  it('keeps the clinic settings behind sign-in', async () => {
    expect((await request(configured.getHttpServer()).get('/v1/abdm')).status).toBe(401)
  })
})
