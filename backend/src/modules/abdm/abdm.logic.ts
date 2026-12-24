// Rules for talking to ABDM that need no database. Sources: docs.abdm.gov.in (HIE-CM v3 reference, catalogue
// 2026.09.16) as summarised in docs/abdm-nhcx-spec-notes.md.

// How a failed call should be treated.
//  retryable: ABDM never handled it (connection failed, 429, 5xx); safe to send again later.
//  rejected:  ABDM refused it (4xx); sending it again unchanged will fail the same way.
//  auth:      our credentials or token were refused; back off, never loop.
//  unknown:   no answer in time; ABDM may have acted on it. Never resent automatically.
export type AbdmErrorKind = 'retryable' | 'rejected' | 'auth' | 'unknown'

export class AbdmError extends Error {
  constructor(
    readonly kind: AbdmErrorKind,
    readonly code: string,
    message: string,
    readonly httpStatus: number | null = null,
  ) {
    super(message)
  }
}

export const clip = (text: string, length = 400) => (text.length > length ? `${text.slice(0, length - 1)}…` : text)

// TIMESTAMP header: UTC, ISO-8601 with milliseconds and a trailing Z (2022-10-06T15:10:00.587Z).
export const abdmTimestamp = (at: Date = new Date()) => at.toISOString()

export interface HeaderInput {
  token: string | null
  requestId: string
  // X-CM-ID. Gateway calls carry it; calls to the ABHA service do not.
  cmId: string | null
  at?: Date
  extra?: Record<string, string>
}

export function outboundHeaders({ token, requestId, cmId, at, extra }: HeaderInput): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'REQUEST-ID': requestId,
    TIMESTAMP: abdmTimestamp(at),
    ...(cmId ? { 'X-CM-ID': cmId } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  }
}

// Error codes come bare ("ABDM-1001") or with a trailing separator ("ABDM-1001: "); some bodies are empty or not JSON.
export function normaliseCode(code: unknown): string | null {
  if (code === null || code === undefined) return null
  const text = String(code).trim().replace(/[\s:]+$/, '')
  return text ? text.slice(0, 60) : null
}

// ABDM error bodies are not uniform across modules, so the code and message are looked for in the known shapes.
export function errorDetail(body: unknown): { code: string | null; message: string | null } {
  if (!body || typeof body !== 'object') return { code: null, message: typeof body === 'string' && body.trim() ? clip(body.trim()) : null }
  const record = body as Record<string, unknown>
  const nested = (record.error && typeof record.error === 'object' ? record.error : record) as Record<string, unknown>
  const code = normaliseCode(nested.code ?? nested.errorCode ?? record.code)
  const raw = nested.message ?? nested.errorMessage ?? record.message ?? record.error_description
  return { code, message: typeof raw === 'string' && raw.trim() ? clip(raw.trim()) : null }
}

export function classifyFailure(status: number, body: unknown): AbdmError {
  const { code, message } = errorDetail(body)
  const fallback = `ABDM answered HTTP ${status}.`
  if (status === 401 || status === 403) return new AbdmError('auth', code ?? `HTTP_${status}`, message ?? fallback, status)
  if (status === 429 || status >= 500) return new AbdmError('retryable', code ?? `HTTP_${status}`, message ?? fallback, status)
  return new AbdmError('rejected', code ?? `HTTP_${status}`, message ?? fallback, status)
}

// Queued calls that fail in a retryable way are tried again after 1, 4, 9 and 16 minutes, then left as failed for a
// person to retry. The fifth attempt is the last.
export const MAX_ATTEMPTS = 5
export function retryAt(attempts: number, now = new Date()): Date | null {
  return attempts >= MAX_ATTEMPTS ? null : new Date(now.getTime() + attempts * attempts * 60_000)
}

// ─── Callbacks ───────────────────────────────────────────────────────────────

export type FacilityRole = 'hip' | 'hiu'

// Every callback path ABDM documents for M1 (Scan & Share), M2 and M3, relative to the bridge URL, with the role the
// receiving facility must hold. Anything else posted to the bridge is refused.
export const CALLBACK_PATHS: Readonly<Record<string, FacilityRole>> = {
  // M1: Scan & Share at the counter.
  '/api/v3/hip/patient/share': 'hip',
  // M2: link token, HIP-initiated linking, SMS notify.
  '/api/v3/hip/token/on-generate-token': 'hip',
  '/api/v3/link/on_carecontext': 'hip',
  '/api/v3/links/context/on-notify': 'hip',
  '/api/v3/patients/sms/on-notify': 'hip',
  // M2: user-initiated discovery and linking.
  '/api/v3/hip/patient/care-context/discover': 'hip',
  '/api/v3/hip/link/care-context/init': 'hip',
  '/api/v3/hip/link/care-context/confirm': 'hip',
  // M2: consent and data flow.
  '/api/v3/consent/request/hip/notify': 'hip',
  '/api/v3/hip/health-information/request': 'hip',
  // M3: consent and data flow.
  '/api/v3/hiu/consent/request/on-init': 'hiu',
  '/api/v3/hiu/consent/request/on-status': 'hiu',
  '/api/v3/hiu/consent/request/notify': 'hiu',
  '/api/v3/hiu/consent/on-fetch': 'hiu',
  '/api/v3/hiu/health-information/on-request': 'hiu',
}

export interface CallbackHeaders {
  authorization?: string
  requestId?: string
  hipId?: string
  hiuId?: string
}

export type CallbackRefusal =
  | { status: 401; code: 'CALLBACK_UNAUTHENTICATED'; reason: string }
  | { status: 400; code: 'CALLBACK_MALFORMED'; reason: string }
  | { status: 404; code: 'CALLBACK_UNKNOWN_PATH'; reason: string }

export interface CallbackShape {
  role: FacilityRole
  facilityId: string
  requestId: string
  // The REQUEST-ID of our call that this callback answers, when it answers one.
  answers: string | null
}

const REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/
const FACILITY_ID = /^[A-Za-z0-9_.-]{3,50}$/

// The checks that need nothing but the request itself. The facility and the answered call are checked against the
// database afterwards. ABDM does not publish keys to verify the bearer token's signature, so its presence is checked
// and the facility and request-id checks carry the weight (docs.abdm.gov.in, "Proving a callback really came from ABDM").
export function inspectCallback(path: string, headers: CallbackHeaders, body: unknown): CallbackShape | CallbackRefusal {
  const role = CALLBACK_PATHS[path]
  if (!role) return { status: 404, code: 'CALLBACK_UNKNOWN_PATH', reason: 'not an ABDM callback path' }

  const bearer = /^Bearer\s+(\S+)$/i.exec(headers.authorization?.trim() ?? '')
  if (!bearer) return { status: 401, code: 'CALLBACK_UNAUTHENTICATED', reason: 'no bearer token' }

  const requestId = headers.requestId?.trim() ?? ''
  if (!REQUEST_ID.test(requestId)) return { status: 400, code: 'CALLBACK_MALFORMED', reason: 'missing or invalid REQUEST-ID' }

  // The header that names the facility normally matches the role; the other one is accepted so a delivery whose header
  // differs from the documentation is still matched against a facility that holds the role.
  const facilityId = (role === 'hip' ? headers.hipId || headers.hiuId : headers.hiuId || headers.hipId)?.trim() ?? ''
  if (!FACILITY_ID.test(facilityId)) return { status: 400, code: 'CALLBACK_MALFORMED', reason: 'missing or invalid X-HIP-ID / X-HIU-ID' }

  return { role, facilityId, requestId, answers: answeredRequestId(body) }
}

// The status a stored callback is acknowledged with. ABDM's guidance is 202 (received, work follows); the Scan & Share
// test cases (SHARE_PATIENT_PROFILE_701) expect the inbound share to be answered 200.
const ACK_200 = new Set(['/api/v3/hip/patient/share'])
export const acknowledgement = (path: string): 200 | 202 => (ACK_200.has(path) ? 200 : 202)

export function answeredRequestId(body: unknown): string | null {
  const response = (body as { response?: { requestId?: unknown } } | null)?.response
  const id = typeof response?.requestId === 'string' ? response.requestId.trim() : ''
  return REQUEST_ID.test(id) ? id : null
}

// A callback that answers a call can carry an error instead of a result.
export function callbackError(body: unknown): { code: string | null; message: string | null } | null {
  const error = (body as { error?: unknown } | null)?.error
  if (!error || typeof error !== 'object') return null
  return errorDetail({ error })
}

export const isFacilityId = (value: string) => FACILITY_ID.test(value)
