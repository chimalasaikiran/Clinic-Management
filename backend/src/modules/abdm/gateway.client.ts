import { randomUUID } from 'node:crypto'
import { Inject, Injectable, Logger } from '@nestjs/common'
import { ENV, Env } from '../../config/env'
import { abdmSettings, AbdmSettings } from './abdm.config'
import { AbdmError, classifyFailure, clip, outboundHeaders } from './abdm.logic'

// The fetch used to reach ABDM. Tests replace it with a fake gateway.
export const ABDM_FETCH = Symbol('ABDM_FETCH')
export type AbdmFetch = typeof fetch

const TIMEOUT_MS = 15_000
// Renew the session this long before ABDM says it expires.
const RENEW_MARGIN_MS = 60_000

export interface GatewayRequest {
  // The gateway (HIE-CM), or the ABHA service that M1 calls go to. Both take the gateway session token.
  host?: 'gateway' | 'abha'
  method: 'GET' | 'POST' | 'PATCH' | 'PUT'
  path: string
  // The REQUEST-ID to send; a new one is made when absent.
  requestId?: string
  body?: unknown
  // Further headers, for example X-HIP-ID, X-LINK-TOKEN or an M1 user token in X-token.
  headers?: Record<string, string>
  // Read the answer as bytes (the ABHA card), not JSON.
  binary?: boolean
}

export interface GatewayResponse {
  status: number
  body: unknown
  requestId: string
  // Set for a binary request.
  bytes?: Buffer
  contentType?: string | null
}

interface Session {
  token: string
  expiresAt: number
}

// Calls to the ABDM gateway (HIE-CM). The session token is kept in memory only: it is never stored, and every API
// instance fetches its own. Docs: POST /api/hiecm/gateway/v3/sessions, then `Authorization: Bearer <accessToken>`.
@Injectable()
export class AbdmGateway {
  private readonly logger = new Logger('AbdmGateway')
  readonly settings: AbdmSettings
  private session: Session | null = null
  private pending: Promise<string> | null = null

  constructor(
    @Inject(ENV) env: Env,
    @Inject(ABDM_FETCH) private readonly fetchFn: AbdmFetch,
  ) {
    this.settings = abdmSettings(env)
  }

  // A valid session token, fetching a new one when none is held or it is about to expire. Concurrent callers share one
  // request, so a burst of calls does not open a burst of sessions.
  async accessToken(now = Date.now()): Promise<string> {
    if (this.session && this.session.expiresAt - RENEW_MARGIN_MS > now) return this.session.token
    this.pending ??= this.openSession().finally(() => {
      this.pending = null
    })
    return this.pending
  }

  // Forget the session, for example after ABDM refused it.
  invalidate() {
    this.session = null
  }

  private async openSession(): Promise<string> {
    const { clientId, clientSecret, gatewayUrl, cmId } = this.requireConfigured()
    const requestId = randomUUID()
    const { status, body } = await this.exchange(`${gatewayUrl}/api/hiecm/gateway/v3/sessions`, {
      method: 'POST',
      headers: outboundHeaders({ token: null, requestId, cmId }),
      body: JSON.stringify({ clientId, clientSecret, grantType: 'client_credentials' }),
    })
    if (status < 200 || status >= 300) {
      const error = classifyFailure(status, body)
      // A wrong client id or secret is answered 401 (900901): report it as a credentials problem, never retry it.
      this.logger.warn({ status, code: error.code, requestId }, 'ABDM refused the gateway session request')
      throw error
    }
    const token = (body as { accessToken?: unknown } | null)?.accessToken
    const expiresIn = Number((body as { expiresIn?: unknown } | null)?.expiresIn)
    if (typeof token !== 'string' || !token) throw new AbdmError('rejected', 'SESSION_WITHOUT_TOKEN', 'ABDM answered the session request without an access token.', status)
    // The lifetime is read from the response, never assumed. Without one, the token is used once and renewed.
    const lifetime = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 0
    this.session = { token, expiresAt: Date.now() + lifetime }
    return token
  }

  // Sends one call. A 2xx answer is returned (ABDM usually answers 202: received, not done). Anything else throws an
  // AbdmError. A refused session token is renewed once, for the case where ABDM ended it before its expiry.
  async send(request: GatewayRequest): Promise<GatewayResponse> {
    const { gatewayUrl, cmId } = this.requireConfigured()
    const abha = request.host === 'abha'
    const base = abha ? this.settings.abhaUrl : gatewayUrl
    if (!base) throw new AbdmError('rejected', 'ABHA_NOT_CONFIGURED', 'The ABHA service address is not set on this server (ABDM_ABHA_URL).')
    const requestId = request.requestId ?? randomUUID()
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken()
      const { status, body, bytes, contentType } = await this.exchange(
        `${base}${request.path}`,
        {
          method: request.method,
          headers: outboundHeaders({ token, requestId, cmId: abha ? null : cmId, extra: request.headers }),
          body: request.body === undefined ? undefined : JSON.stringify(request.body),
        },
        request.binary,
      )
      if (status >= 200 && status < 300) return { status, body, requestId, bytes, contentType }
      if (status === 401 && attempt === 0) {
        this.invalidate()
        continue
      }
      throw classifyFailure(status, body)
    }
  }

  // Pushes encrypted records to a requester's data push URL. That address belongs to the requester, not to ABDM, so
  // no gateway token or other credential is sent with it. A 2xx answer is returned; anything else throws an AbdmError.
  async push(url: string, body: unknown): Promise<{ status: number }> {
    const { status, body: answer } = await this.exchange(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      // A redirect could lead anywhere, including inside our own network: refuse to follow one.
      redirect: 'error',
    })
    if (status >= 200 && status < 300) return { status }
    throw classifyFailure(status, answer)
  }

  private requireConfigured() {
    const { configured, clientId, clientSecret, gatewayUrl, cmId } = this.settings
    if (!configured || !clientId || !clientSecret || !gatewayUrl || !cmId) {
      throw new AbdmError('rejected', 'ABDM_NOT_CONFIGURED', 'ABDM is not connected on this server: ABDM_CLIENT_ID and ABDM_CLIENT_SECRET are not set.')
    }
    return { clientId, clientSecret, gatewayUrl, cmId }
  }

  private async exchange(url: string, init: RequestInit, binary = false): Promise<{ status: number; body: unknown; bytes?: Buffer; contentType?: string | null }> {
    let response: Response
    try {
      response = await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch (error) {
      // A timeout may come after ABDM accepted the call; a failed connection never reached it.
      if (error instanceof Error && error.name === 'TimeoutError') throw new AbdmError('unknown', 'TIMEOUT', 'ABDM did not answer in time; the call may or may not have been received.')
      throw new AbdmError('retryable', 'NETWORK', 'Could not reach ABDM.')
    }
    if (binary && response.ok) {
      return { status: response.status, body: null, bytes: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') }
    }
    const text = await response.text()
    let body: unknown = text || null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      // Error pages are not always JSON; keep a short piece of the text.
      body = clip(text, 300)
    }
    return { status: response.status, body }
  }
}
