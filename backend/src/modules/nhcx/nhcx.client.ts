import { KeyObject } from 'node:crypto'
import { Inject, Injectable, Logger } from '@nestjs/common'
import { ENV, Env } from '../../config/env'
import { errorDetail } from '../abdm/abdm.logic'
import { ABDM_FETCH, AbdmFetch, AbdmGateway } from '../abdm/gateway.client'
import { clip, NhcxError, nhcxSettings, NhcxSettings, readPublicKey } from './nhcx.logic'

const TIMEOUT_MS = 20_000
// Another participant's certificate is looked up again after this long, so a rotated certificate is picked up.
const KEY_CACHE_MS = 60 * 60_000

export interface RegistryParticipant {
  code: string
  name: string | null
  status: string | null
  endpointUrl: string | null
  encryptionCert: string | null
  roles: string[]
}

// Reads one participant from a participant/search answer: { participants: [ { participant_code, status, ... } ] }.
export function readRegistryParticipant(body: unknown, code: string): RegistryParticipant | null {
  const list = (body as { participants?: unknown } | null)?.participants
  if (!Array.isArray(list)) return null
  const entry = list.find((item) => item && typeof item === 'object' && (item as { participant_code?: unknown }).participant_code === code) as Record<string, unknown> | undefined
  if (!entry) return null
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null)
  return {
    code,
    name: text(entry.participant_name),
    status: text(entry.status),
    endpointUrl: text(entry.endpoint_url),
    encryptionCert: text(entry.encryption_cert),
    roles: Array.isArray(entry.roles) ? entry.roles.filter((role): role is string => typeof role === 'string') : [],
  }
}

export function classifyNhcxFailure(status: number, body: unknown): NhcxError {
  const { code, message } = errorDetail(body)
  const fallback = `NHCX answered HTTP ${status}.`
  if (status === 401 || status === 403) return new NhcxError('auth', code ?? `HTTP_${status}`, message ?? fallback, status)
  if (status === 429 || status >= 500) return new NhcxError('retryable', code ?? `HTTP_${status}`, message ?? fallback, status)
  return new NhcxError('rejected', code ?? `HTTP_${status}`, message ?? fallback, status)
}

// Calls to NHCX: the exchange and its participant registry. Both take the ABDM gateway session token, sent as
// `bearer_auth: Bearer <token>` (docs.abdm.gov.in/docs/nhcx/v1/reference/authentication).
@Injectable()
export class NhcxClient {
  private readonly logger = new Logger('NhcxClient')
  readonly settings: NhcxSettings
  private readonly keys = new Map<string, { key: KeyObject; until: number }>()

  constructor(
    @Inject(ENV) env: Env,
    @Inject(ABDM_FETCH) private readonly fetchFn: AbdmFetch,
    private readonly gateway: AbdmGateway,
  ) {
    this.settings = nhcxSettings(env)
  }

  get configured() {
    return Boolean(this.gateway.settings.configured && this.gateway.settings.key && this.settings.exchangeUrl && this.settings.registryUrl)
  }

  // A participant as the registry lists it, or null when the registry has no such code.
  async participant(code: string): Promise<RegistryParticipant | null> {
    const body = await this.post(this.require('registry'), '/participant/search', { participant_code: code })
    return readRegistryParticipant(body, code)
  }

  // The key to encrypt a message for another participant, from its registered certificate.
  async recipientKey(code: string, now = Date.now()): Promise<KeyObject> {
    const cached = this.keys.get(code)
    if (cached && cached.until > now) return cached.key
    const found = await this.participant(code)
    if (!found) throw new NhcxError('rejected', 'RECIPIENT_NOT_REGISTERED', `NHCX has no participant ${code}.`)
    const key = readPublicKey(found.encryptionCert)
    if (!key) throw new NhcxError('rejected', 'RECIPIENT_CERTIFICATE_UNREADABLE', `The certificate NHCX holds for ${code} could not be read.`)
    this.keys.set(code, { key, until: now + KEY_CACHE_MS })
    return key
  }

  forgetKey(code: string) {
    this.keys.delete(code)
  }

  // Sends one encrypted message. The exchange answers 202 with a receipt: received and queued, not processed.
  async send(action: string, payload: string): Promise<{ status: number; receipt: unknown }> {
    const body = await this.post(this.require('exchange'), `/v1/${action}`, { payload })
    return { status: 202, receipt: body }
  }

  private require(host: 'exchange' | 'registry'): string {
    const url = host === 'exchange' ? this.settings.exchangeUrl : this.settings.registryUrl
    if (!this.gateway.settings.configured) throw new NhcxError('rejected', 'ABDM_NOT_CONFIGURED', 'NHCX uses the ABDM connection, which is not set up on this server.')
    if (!url) throw new NhcxError('rejected', 'NHCX_NOT_CONFIGURED', host === 'exchange' ? 'The NHCX exchange address is not set on this server (NHCX_EXCHANGE_URL).' : 'The NHCX registry address is not set on this server (NHCX_REGISTRY_URL).')
    return url
  }

  private async post(base: string, path: string, body: unknown): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      let token: string
      try {
        token = await this.gateway.accessToken()
      } catch (error) {
        const failure = error as { kind?: string; code?: string; message?: string; httpStatus?: number | null }
        throw new NhcxError(failure.kind === 'retryable' ? 'retryable' : 'auth', failure.code ?? 'SESSION_FAILED', failure.message ?? 'Could not open an ABDM session.', failure.httpStatus ?? null)
      }
      const { status, answer } = await this.exchange(`${base}${path}`, token, body)
      if (status >= 200 && status < 300) return answer
      if (status === 401 && attempt === 0) {
        this.gateway.invalidate()
        continue
      }
      const error = classifyNhcxFailure(status, answer)
      this.logger.warn({ path, status, code: error.code }, 'NHCX refused a call')
      throw error
    }
  }

  private async exchange(url: string, token: string, body: unknown): Promise<{ status: number; answer: unknown }> {
    let response: Response
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', bearer_auth: `Bearer ${token}` },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') throw new NhcxError('unknown', 'TIMEOUT', 'NHCX did not answer in time; the message may or may not have been received.')
      throw new NhcxError('retryable', 'NETWORK', 'Could not reach NHCX.')
    }
    const text = await response.text()
    let answer: unknown = null
    try {
      answer = text ? JSON.parse(text) : null
    } catch {
      answer = clip(text, 300)
    }
    return { status: response.status, answer }
  }
}
