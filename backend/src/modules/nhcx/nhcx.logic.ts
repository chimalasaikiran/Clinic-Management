import { constants, createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, generateKeyPairSync, KeyObject, privateDecrypt, publicEncrypt, randomBytes, randomUUID, sign, X509Certificate } from 'node:crypto'
import type { Env } from '../../config/env'

// NHCX, as documented at https://docs.abdm.gov.in/docs/nhcx/v1 (checked 2026-12-20; docs/abdm-nhcx-spec-notes.md §13).

export const SANDBOX_EXCHANGE_URL = 'https://apisbx.abdm.gov.in/hcx'
export const SANDBOX_REGISTRY_URL = 'https://apisbx.abdm.gov.in/pmjay/sbxhcx/participanthcxservice'
// NHCX calls <endpoint_url>/v1/<path>; the endpoint URL registered for each participant is PUBLIC_API_URL + this.
export const NHCX_PREFIX = 'nhcx'

export interface NhcxSettings {
  exchangeUrl: string | null
  registryUrl: string | null
  // What each branch registers with NHCX as endpoint_url, or null without PUBLIC_API_URL.
  endpointUrl: string | null
}

export function nhcxSettings(env: Env): NhcxSettings {
  const sandbox = env.ABDM_ENVIRONMENT === 'sandbox'
  const trim = (value: string | null | undefined) => value?.replace(/\/+$/, '') ?? null
  return {
    exchangeUrl: trim(env.NHCX_EXCHANGE_URL ?? (sandbox ? SANDBOX_EXCHANGE_URL : null)),
    registryUrl: trim(env.NHCX_REGISTRY_URL ?? (sandbox ? SANDBOX_REGISTRY_URL : null)),
    endpointUrl: env.PUBLIC_API_URL ? `${trim(env.PUBLIC_API_URL)}/${NHCX_PREFIX}` : null,
  }
}

// ─── Actions ──────────────────────────────────────────────────────────────────

// What a provider sends, and what it receives. Paths are given without /v1/.
export const OUTGOING_ACTIONS = [
  'coverageeligibility/check',
  'preauth/submit',
  'claim/submit',
  'communication/on_request',
  'paymentnotice/on_request',
  'status',
] as const
export type OutgoingAction = (typeof OUTGOING_ACTIONS)[number]

export const INCOMING_ACTIONS = [
  'coverageeligibility/on_check',
  'preauth/on_submit',
  'claim/on_submit',
  'communication/request',
  'paymentnotice/request',
  'on_status',
  'error',
] as const
export type IncomingAction = (typeof INCOMING_ACTIONS)[number]

export const isIncomingAction = (value: string): value is IncomingAction => (INCOMING_ACTIONS as readonly string[]).includes(value)

// x-hcx-status values in the current workflow sheet.
export const PROTOCOL_STATUSES = ['request.initiated', 'request.queued', 'request.dispatched', 'request.stopped', 'response.partial', 'response.complete', 'response.error'] as const
export type ProtocolStatus = (typeof PROTOCOL_STATUSES)[number]

// ─── Errors ───────────────────────────────────────────────────────────────────

export type NhcxErrorKind = 'retryable' | 'rejected' | 'auth' | 'unknown'

export class NhcxError extends Error {
  constructor(
    readonly kind: NhcxErrorKind,
    readonly code: string,
    message: string,
    readonly httpStatus: number | null = null,
  ) {
    super(message)
  }
}

// ─── Protocol header ──────────────────────────────────────────────────────────

// ISO 8601 in India time with its offset, as in NHCX's JWE page sample ("2026-09-04T11:46:34+05:30"). The sources
// disagree on this format; it is to be confirmed in the sandbox.
export function hcxTimestamp(at: Date = new Date()): string {
  const ist = new Date(at.getTime() + 330 * 60_000)
  return `${ist.toISOString().slice(0, 19)}+05:30`
}

export interface ProtocolHeader {
  'x-hcx-sender_code': string
  'x-hcx-recipient_code': string
  'x-hcx-api_call_id': string
  'x-hcx-correlation_id': string
  'x-hcx-request_id'?: string
  'x-hcx-timestamp': string
  'x-hcx-status': string
  'x-hcx-workflow_id'?: string
  'x-hcx-ben-abha-id'?: string
  'x-hcx-error_details'?: { code: string; message: string; trace?: string }
  [field: string]: unknown
}

export interface HeaderInput {
  sender: string
  recipient: string
  status: ProtocolStatus
  // A request starts its own thread (correlation id = its api_call_id); a response repeats the request's.
  correlationId?: string
  apiCallId?: string
  workflowId?: string | null
  abhaNumber?: string | null
  error?: { code: string; message: string; trace?: string } | null
  at?: Date
}

export function protocolHeader(input: HeaderInput): ProtocolHeader {
  const apiCallId = input.apiCallId ?? randomUUID()
  const header: ProtocolHeader = {
    'x-hcx-sender_code': input.sender,
    'x-hcx-recipient_code': input.recipient,
    'x-hcx-api_call_id': apiCallId,
    'x-hcx-correlation_id': input.correlationId ?? apiCallId,
    // Optional in the spec, but NHA's docs advise sending a fresh one.
    'x-hcx-request_id': randomUUID(),
    'x-hcx-timestamp': hcxTimestamp(input.at),
    'x-hcx-status': input.status,
  }
  if (input.workflowId) header['x-hcx-workflow_id'] = input.workflowId
  // NHCX-1018: the ABHA number is sent as XX-XXXX-XXXX-XXXX.
  if (input.abhaNumber) header['x-hcx-ben-abha-id'] = formatAbhaNumber(input.abhaNumber)
  if (input.error) header['x-hcx-error_details'] = input.error
  return header
}

export function formatAbhaNumber(value: string): string {
  const digits = value.replace(/\D/g, '')
  return digits.length === 14 ? `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 10)}-${digits.slice(10)}` : value
}

const MANDATORY = ['x-hcx-sender_code', 'x-hcx-recipient_code', 'x-hcx-api_call_id', 'x-hcx-correlation_id', 'x-hcx-timestamp', 'x-hcx-status'] as const

// The protocol fields of an incoming message, or the first one missing.
export function readProtocolHeader(header: Record<string, unknown>): { ok: true; header: ProtocolHeader } | { ok: false; field: string } {
  for (const field of MANDATORY) {
    const value = header[field]
    if (typeof value !== 'string' || !value.trim() || value.length > 80) return { ok: false, field }
  }
  return { ok: true, header: header as ProtocolHeader }
}

// The answer to a message NHCX delivers to us, in the shape of the exchange's own receipt.
export function receiptBody(header: Pick<ProtocolHeader, 'x-hcx-api_call_id' | 'x-hcx-correlation_id' | 'x-hcx-sender_code' | 'x-hcx-recipient_code'> | null, action: string, error: { code: string; message: string } | null, at = new Date()) {
  const ist = new Date(at.getTime() + 330 * 60_000).toISOString()
  const timestamp = `${ist.slice(8, 10)}/${ist.slice(5, 7)}/${ist.slice(0, 4)} ${ist.slice(11, 19)}:${ist.slice(20, 23)}`
  return {
    timestamp,
    api_call_id: header?.['x-hcx-api_call_id'] ?? null,
    correlation_id: header?.['x-hcx-correlation_id'] ?? null,
    result: header
      ? { sender_code: header['x-hcx-sender_code'], recipient_code: header['x-hcx-recipient_code'], entity_type: action.split('/')[0], protocol_status: error ? 'request.error' : 'request.queued' }
      : null,
    error: error ?? undefined,
  }
}

// ─── JWE (compact serialisation) ──────────────────────────────────────────────

const b64u = (value: Buffer | string) => Buffer.from(value).toString('base64url')

// Encrypts a payload for one recipient: RSA-OAEP-256 wraps a fresh AES-256-GCM key; the protected header is the
// additional authenticated data, so it cannot be altered without the decryption failing.
export function jweEncrypt(header: Record<string, unknown>, plaintext: string, recipient: KeyObject): string {
  const protectedHeader = b64u(JSON.stringify({ alg: 'RSA-OAEP-256', enc: 'A256GCM', ...header }))
  const cek = randomBytes(32)
  const encryptedKey = publicEncrypt({ key: recipient, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, cek)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', cek, iv)
  cipher.setAAD(Buffer.from(protectedHeader, 'ascii'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return [protectedHeader, b64u(encryptedKey), b64u(iv), b64u(ciphertext), b64u(cipher.getAuthTag())].join('.')
}

// The protected header, readable without the key: it says who the message is for, so the right key can be chosen.
export function jweHeader(compact: string): Record<string, unknown> | null {
  if (typeof compact !== 'string' || compact.length > 30_000_000) return null
  const parts = compact.split('.')
  if (parts.length !== 5) return null
  try {
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as unknown
    return header && typeof header === 'object' && !Array.isArray(header) ? (header as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function jweDecrypt(compact: string, privateKey: KeyObject): { header: Record<string, unknown>; plaintext: string } {
  const header = jweHeader(compact)
  if (!header) throw new NhcxError('rejected', 'INVALID_JWE', 'The payload is not a compact JWE.')
  // NHCX documents RSA-OAEP-256; one older page says RSA-OAEP (SHA-1), which is accepted when received.
  const oaepHash = header.alg === 'RSA-OAEP-256' ? 'sha256' : header.alg === 'RSA-OAEP' ? 'sha1' : null
  if (!oaepHash || header.enc !== 'A256GCM') throw new NhcxError('rejected', 'UNSUPPORTED_JWE', 'The payload is not encrypted with RSA-OAEP-256 and A256GCM.')
  const [protectedHeader, encryptedKey, iv, ciphertext, tag] = compact.split('.') as [string, string, string, string, string]
  try {
    const cek = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash }, Buffer.from(encryptedKey, 'base64url'))
    const decipher = createDecipheriv('aes-256-gcm', cek, Buffer.from(iv, 'base64url'))
    decipher.setAAD(Buffer.from(protectedHeader, 'ascii'))
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8')
    return { header, plaintext }
  } catch {
    throw new NhcxError('rejected', 'DECRYPTION_FAILED', 'The payload could not be decrypted with this participant’s key.')
  }
}

// ─── Keys and certificates ────────────────────────────────────────────────────

// A minimal DER writer: enough for one self-signed X.509 certificate.
function der(tag: number, content: Buffer): Buffer {
  const length = content.length
  let head: Buffer
  if (length < 0x80) head = Buffer.from([tag, length])
  else {
    const bytes: number[] = []
    for (let rest = length; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff)
    head = Buffer.from([tag, 0x80 | bytes.length, ...bytes])
  }
  return Buffer.concat([head, content])
}
const seq = (...items: Buffer[]) => der(0x30, Buffer.concat(items))
const set = (...items: Buffer[]) => der(0x31, Buffer.concat(items))
function oid(value: string): Buffer {
  const [first = 0, second = 0, ...rest] = value.split('.').map(Number)
  const bytes = [40 * first + second]
  for (const part of rest) {
    const chunk = [part & 0x7f]
    for (let n = part >> 7; n > 0; n >>= 7) chunk.unshift((n & 0x7f) | 0x80)
    bytes.push(...chunk)
  }
  return der(0x06, Buffer.from(bytes))
}
const utf8 = (value: string) => der(0x0c, Buffer.from(value, 'utf8'))
function utcTime(at: Date): Buffer {
  const iso = at.toISOString()
  return der(0x17, Buffer.from(`${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`, 'ascii'))
}
function positiveInteger(bytes: Buffer): Buffer {
  return der(0x02, (bytes[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes)
}
const SHA256_WITH_RSA = seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]))

export const CERTIFICATE_DAYS = 365

export interface ParticipantKeys {
  privateKeyPem: string
  certificatePem: string
  expiresAt: Date
}

// A 2048-bit RSA key and a self-signed X.509 certificate valid for a year, as NHCX's "Your certificate" page makes
// with openssl. The certificate names the branch's HFR ID; NHCX uses it only to encrypt messages to us.
export function makeParticipantKeys(commonName: string, now = new Date()): ParticipantKeys {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const name = seq(set(seq(oid('2.5.4.3'), utf8(commonName.slice(0, 64)))), set(seq(oid('2.5.4.10'), utf8('Clinic OS'))))
  const notBefore = new Date(now.getTime() - 5 * 60_000)
  const expiresAt = new Date(now.getTime() + CERTIFICATE_DAYS * 24 * 60 * 60_000)
  const serial = randomBytes(16)
  serial[0] = (serial[0] ?? 0) & 0x7f
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    positiveInteger(serial),
    SHA256_WITH_RSA,
    name,
    seq(utcTime(notBefore), utcTime(expiresAt)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  )
  const signature = sign('sha256', tbs, privateKey)
  const certificate = seq(tbs, SHA256_WITH_RSA, der(0x03, Buffer.concat([Buffer.from([0]), signature])))
  const body = certificate.toString('base64').match(/.{1,64}/g)!.join('\n')
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    certificatePem: `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`,
    expiresAt,
  }
}

// What NHCX's registry takes as encryption_cert: the PEM file, base64-encoded (it starts "LS0tLS1CRUdJTi").
export const registrationCertificate = (certificatePem: string) => Buffer.from(certificatePem, 'utf8').toString('base64')

// Another participant's encryption key, from what the registry returns: an X.509 certificate in PEM, the same base64
// encoded, or (some participants) a bare public key. Null when none of these reads.
export function readPublicKey(value: unknown): KeyObject | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 20_000) return null
  const candidates = [value.trim()]
  if (!value.includes('-----BEGIN')) {
    const decoded = Buffer.from(value.trim(), 'base64').toString('utf8')
    if (decoded.includes('-----BEGIN')) candidates.push(decoded.trim())
    else candidates.push(`-----BEGIN PUBLIC KEY-----\n${value.trim()}\n-----END PUBLIC KEY-----`)
  }
  for (const pem of candidates) {
    try {
      if (pem.includes('BEGIN CERTIFICATE')) return new X509Certificate(pem).publicKey
      if (pem.includes('BEGIN PUBLIC KEY')) return createPublicKey(pem)
    } catch {
      // Try the next reading.
    }
  }
  return null
}

export const privateKeyFrom = (pem: string) => createPrivateKey(pem)

// The same key in two encodings: compares a registry certificate with ours.
export function sameKey(a: KeyObject | null, b: KeyObject | null): boolean {
  if (!a || !b) return false
  return a.export({ type: 'spki', format: 'der' }).equals(b.export({ type: 'spki', format: 'der' }))
}

// Participant codes as NHCX's examples show them (1000004446@hcx); the format rule is not published, so this only
// keeps out what cannot be one.
export const isParticipantCode = (value: string) => /^[A-Za-z0-9._-]{3,60}(@[A-Za-z0-9._-]{2,15})?$/.test(value)

export const clip = (text: string, length = 400) => (text.length > length ? `${text.slice(0, length - 1)}…` : text)
