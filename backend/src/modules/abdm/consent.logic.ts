import { isIP } from 'node:net'

// Rules for consent and data transfer as HIP (M2) that need no database. Shapes are from ABDM's HIE-CM v3 M2
// reference and NHA's ABDM-wrapper, as summarised in docs/abdm-nhcx-spec-notes.md.

const text = (value: unknown, max = 200) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)

// ABDM writes timestamps as ISO-8601, sometimes without a zone ("2021-09-25T12:52:34.925"). Those are UTC.
export function abdmDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const raw = value.trim()
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw}Z`
  const date = new Date(zoned)
  return Number.isNaN(date.getTime()) ? null : date
}

export type ConsentNotice =
  | { kind: 'granted'; consent: GrantedConsent; signature: string | null }
  | { kind: 'ended'; status: 'revoked' | 'expired' | 'denied'; consentId: string }
  | { kind: 'malformed'; consentId: string | null; reason: string }

export interface GrantedConsent {
  consentId: string
  abhaAddress: string
  hipId: string | null
  hiTypes: string[]
  careContexts: Array<{ patientReference: string | null; careContextReference: string }>
  dateFrom: Date
  dateTo: Date
  eraseAt: Date
  purposeCode: string | null
  purposeText: string | null
  hiuId: string | null
  hiuName: string | null
  requesterName: string | null
  // consentDetail as received, kept whole.
  detail: unknown
}

const ENDED: Record<string, 'revoked' | 'expired' | 'denied'> = { REVOKED: 'revoked', EXPIRED: 'expired', DENIED: 'denied' }

export function readConsentNotice(body: unknown): ConsentNotice {
  const notification = ((body ?? {}) as { notification?: Record<string, unknown> }).notification ?? {}
  const detail = (notification.consentDetail ?? null) as Record<string, any> | null
  const status = text(notification.status, 20)?.toUpperCase() ?? ''
  const consentId = text(notification.consentId, 64) ?? text(detail?.consentId, 64)
  if (ENDED[status]) return consentId ? { kind: 'ended', status: ENDED[status]!, consentId } : { kind: 'malformed', consentId: null, reason: 'no consent id' }
  if (status !== 'GRANTED') return { kind: 'malformed', consentId, reason: `unknown status ${status || '(none)'}` }
  if (!consentId || !detail) return { kind: 'malformed', consentId, reason: 'no consent detail' }

  const permission = (detail.permission ?? {}) as Record<string, any>
  const dateFrom = abdmDate(permission.dateRange?.from)
  const dateTo = abdmDate(permission.dateRange?.to)
  const eraseAt = abdmDate(permission.dataEraseAt)
  const abhaAddress = text(detail.patient?.id, 100)
  const careContexts = (Array.isArray(detail.careContexts) ? detail.careContexts : []).flatMap((entry: any) => {
    const reference = text(entry?.careContextReference, 64)
    return reference ? [{ patientReference: text(entry?.patientReference, 64), careContextReference: reference }] : []
  })
  const hiTypes = (Array.isArray(detail.hiTypes) ? detail.hiTypes : []).flatMap((type: unknown) => (text(type, 40) ? [text(type, 40)!] : []))
  if (!abhaAddress || !dateFrom || !dateTo || !eraseAt || !careContexts.length || !hiTypes.length) {
    return { kind: 'malformed', consentId, reason: 'consent detail is missing its patient, care contexts, record types or dates' }
  }
  return {
    kind: 'granted',
    signature: text(notification.signature, 4000),
    consent: {
      consentId, abhaAddress, hipId: text(detail.hip?.id, 50), hiTypes, careContexts, dateFrom, dateTo, eraseAt,
      purposeCode: text(detail.purpose?.code, 40), purposeText: text(detail.purpose?.text, 200),
      hiuId: text(detail.hiu?.id, 80), hiuName: text(detail.hiu?.name, 200), requesterName: text(detail.requester?.name, 200),
      detail,
    },
  }
}

export interface KeyMaterial {
  cryptoAlg: string
  curve: string
  dhPublicKey: { expiry: string | null; parameters: string | null; keyValue: string }
  nonce: string
}

export interface HiRequest {
  transactionId: string
  consentId: string
  dateFrom: Date
  dateTo: Date
  dataPushUrl: string
  keyMaterial: KeyMaterial
}

export function readHiRequest(body: unknown): { request: HiRequest } | { transactionId: string | null; reason: string } {
  const record = (body ?? {}) as Record<string, any>
  const transactionId = text(record.transactionId, 64)
  const hi = (record.hiRequest ?? {}) as Record<string, any>
  const consentId = text(hi.consent?.id, 64)
  const dateFrom = abdmDate(hi.dateRange?.from)
  const dateTo = abdmDate(hi.dateRange?.to)
  const dataPushUrl = text(hi.dataPushUrl, 500)
  const key = (hi.keyMaterial ?? {}) as Record<string, any>
  const keyValue = text(key.dhPublicKey?.keyValue, 1000)
  const nonce = text(key.nonce, 200)
  if (!transactionId) return { transactionId: null, reason: 'no transaction id' }
  if (!consentId || !dateFrom || !dateTo || !dataPushUrl || !keyValue || !nonce) return { transactionId, reason: 'the request is missing its consent, date range, push URL or key material' }
  return {
    request: {
      transactionId, consentId, dateFrom, dateTo, dataPushUrl,
      keyMaterial: {
        cryptoAlg: text(key.cryptoAlg, 40) ?? 'ECDH',
        curve: text(key.curve, 40) ?? 'Curve25519',
        dhPublicKey: { expiry: text(key.dhPublicKey?.expiry, 40), parameters: text(key.dhPublicKey?.parameters, 200), keyValue },
        nonce,
      },
    },
  }
}

// HIP_INIT_SHARE_CARECONTEXT, observation 6: the requested range lies inside the consented one.
export const rangeInside = (inner: { from: Date; to: Date }, outer: { from: Date; to: Date }) =>
  inner.from.getTime() >= outer.from.getTime() && inner.to.getTime() <= outer.to.getTime() && inner.from.getTime() <= inner.to.getTime()

// The push goes straight to the requester, not through ABDM, so the address is checked before anything is sent:
// HTTPS, a host name, and never a loopback, private or link-local address. A host name that resolves to one is not
// caught here (that needs a resolving proxy); the consent and the requester's key still bind what is sent.
export function pushUrlProblem(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'not a URL'
  }
  if (url.protocol !== 'https:') return 'not HTTPS'
  if (url.username || url.password) return 'carries credentials'
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return 'a local host'
  const family = isIP(host)
  if (family === 4) {
    const [a, b] = host.split('.').map(Number) as [number, number]
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224) return 'a private address'
  }
  if (family === 6 && (host === '::1' || host === '::' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:'))) return 'a private address'
  return null
}

// Pages of seven entries, as NHA's reference integration sends them.
export const PAGE_SIZE = 7
export function pages<T>(entries: readonly T[], size = PAGE_SIZE): T[][] {
  const out: T[][] = []
  for (let i = 0; i < entries.length; i += size) out.push(entries.slice(i, i + size))
  return out
}

// The refusals ABDM's M2 error list names for the HIP's consent checks (errors/m2.yaml).
export const CONSENT_UNKNOWN = { code: 'ABDM-1112', message: 'Invalid or already expired consent artefact id' }
export const CONSENT_EXPIRED = { code: 'ABDM-1061', message: 'Consent artefact expired' }
export const CONSENT_NOT_GRANTED = { code: 'ABDM-1062', message: 'Consent Not granted' }
