import { createPrivateKey, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { compactDecrypt, CompactEncrypt } from 'jose'
import { describe, expect, it } from 'vitest'
import {
  formatAbhaNumber,
  hcxTimestamp,
  isParticipantCode,
  jweDecrypt,
  jweEncrypt,
  jweHeader,
  makeParticipantKeys,
  nhcxSettings,
  protocolHeader,
  readProtocolHeader,
  readPublicKey,
  receiptBody,
  registrationCertificate,
  sameKey,
} from '../../src/modules/nhcx/nhcx.logic'
import type { Env } from '../../src/config/env'

const keys = makeParticipantKeys('IN2810014366', new Date('2026-12-20T10:00:00Z'))
const privateKey = createPrivateKey(keys.privateKeyPem)

describe('participant certificate', () => {
  it('is a self-signed X.509 certificate over a 2048-bit RSA key, valid for a year', () => {
    const certificate = new X509Certificate(keys.certificatePem)
    expect(certificate.subject).toContain('CN=IN2810014366')
    expect(certificate.issuer).toBe(certificate.subject)
    expect(certificate.verify(certificate.publicKey)).toBe(true)
    expect(certificate.publicKey.asymmetricKeyDetails?.modulusLength).toBe(2048)
    expect(new Date(certificate.validTo).toISOString().slice(0, 10)).toBe('2027-12-20')
    expect(keys.expiresAt.toISOString().slice(0, 10)).toBe('2027-12-20')
    expect(sameKey(certificate.publicKey, readPublicKey(keys.certificatePem))).toBe(true)
  })

  it('is registered as base64 of the PEM, and read back from any form the registry returns', () => {
    const registered = registrationCertificate(keys.certificatePem)
    expect(registered.startsWith('LS0tLS1CRUdJTi')).toBe(true)
    const own = new X509Certificate(keys.certificatePem).publicKey
    expect(sameKey(readPublicKey(registered), own)).toBe(true)
    const spki = own.export({ type: 'spki', format: 'pem' }).toString()
    expect(sameKey(readPublicKey(spki), own)).toBe(true)
    // A bare base64 key without PEM armour, as some participants register.
    expect(sameKey(readPublicKey(spki.replace(/-----[A-Z ]+-----|\s/g, '')), own)).toBe(true)
    expect(readPublicKey('not a key')).toBeNull()
    expect(readPublicKey(null)).toBeNull()
  })
})

describe('JWE envelope', () => {
  const header = protocolHeader({ sender: '1000004446@hcx', recipient: '1000003538@hcx', status: 'request.initiated', workflowId: '15', abhaNumber: '91123456789012' })

  it('round-trips, and the protected header is readable without the key', () => {
    const compact = jweEncrypt(header, '{"resourceType":"Bundle"}', new X509Certificate(keys.certificatePem).publicKey)
    expect(compact.split('.')).toHaveLength(5)
    expect(jweHeader(compact)).toMatchObject({ alg: 'RSA-OAEP-256', enc: 'A256GCM', 'x-hcx-recipient_code': '1000003538@hcx' })
    expect(jweDecrypt(compact, privateKey)).toEqual({ header: expect.objectContaining(header), plaintext: '{"resourceType":"Bundle"}' })
  })

  it('is read by a standard JOSE library, and reads what one makes', async () => {
    const compact = jweEncrypt(header, 'hello exchange', new X509Certificate(keys.certificatePem).publicKey)
    const opened = await compactDecrypt(compact, privateKey)
    expect(new TextDecoder().decode(opened.plaintext)).toBe('hello exchange')
    expect(opened.protectedHeader).toMatchObject({ 'x-hcx-workflow_id': '15' })

    const made = await new CompactEncrypt(new TextEncoder().encode('from the insurer'))
      .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM', 'x-hcx-status': 'response.complete' })
      .encrypt(new X509Certificate(keys.certificatePem).publicKey)
    expect(jweDecrypt(made, privateKey).plaintext).toBe('from the insurer')
  })

  it('refuses a tampered header, a wrong key and an unsupported algorithm', () => {
    const compact = jweEncrypt(header, 'secret', new X509Certificate(keys.certificatePem).publicKey)
    const parts = compact.split('.')
    const forged = Buffer.from(JSON.stringify({ ...jweHeader(compact), 'x-hcx-recipient_code': 'someone-else' })).toString('base64url')
    expect(() => jweDecrypt([forged, ...parts.slice(1)].join('.'), privateKey)).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }))
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    expect(() => jweDecrypt(compact, other)).toThrow(expect.objectContaining({ code: 'DECRYPTION_FAILED' }))
    const weak = Buffer.from(JSON.stringify({ alg: 'RSA1_5', enc: 'A128CBC-HS256' })).toString('base64url')
    expect(() => jweDecrypt([weak, ...parts.slice(1)].join('.'), privateKey)).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_JWE' }))
    expect(jweHeader('a.b.c')).toBeNull()
    expect(() => jweDecrypt('not-a-jwe', privateKey)).toThrow(expect.objectContaining({ code: 'INVALID_JWE' }))
  })
})

describe('protocol header', () => {
  it('starts a thread with its own call id, and a response repeats the request’s', () => {
    const request = protocolHeader({ sender: 'a@hcx', recipient: 'b@hcx', status: 'request.initiated' })
    expect(request['x-hcx-correlation_id']).toBe(request['x-hcx-api_call_id'])
    expect(request['x-hcx-request_id']).toMatch(/^[0-9a-f-]{36}$/)
    const response = protocolHeader({ sender: 'b@hcx', recipient: 'a@hcx', status: 'response.complete', correlationId: request['x-hcx-correlation_id'] })
    expect(response['x-hcx-correlation_id']).toBe(request['x-hcx-api_call_id'])
    expect(response['x-hcx-api_call_id']).not.toBe(request['x-hcx-api_call_id'])
    expect(request).not.toHaveProperty('x-hcx-workflow_id')
  })

  it('sends the ABHA number grouped and the time in IST', () => {
    expect(formatAbhaNumber('91123456789012')).toBe('91-1234-5678-9012')
    expect(formatAbhaNumber('91-1234-5678-9012')).toBe('91-1234-5678-9012')
    expect(hcxTimestamp(new Date('2026-09-04T06:16:34.250Z'))).toBe('2026-09-04T11:46:34+05:30')
  })

  it('names the first missing mandatory field of an incoming message', () => {
    const header = protocolHeader({ sender: 'a@hcx', recipient: 'b@hcx', status: 'response.complete' })
    expect(readProtocolHeader(header)).toMatchObject({ ok: true })
    const { 'x-hcx-correlation_id': _dropped, ...rest } = header
    expect(readProtocolHeader(rest)).toEqual({ ok: false, field: 'x-hcx-correlation_id' })
  })

  it('answers a delivered message in the exchange’s receipt shape', () => {
    const header = protocolHeader({ sender: 'payer@hcx', recipient: 'us@hcx', status: 'response.complete' })
    expect(receiptBody(header, 'claim/on_submit', null, new Date('2026-12-20T06:30:00.123Z'))).toEqual({
      timestamp: '20/12/2026 12:00:00:123',
      api_call_id: header['x-hcx-api_call_id'],
      correlation_id: header['x-hcx-correlation_id'],
      result: { sender_code: 'payer@hcx', recipient_code: 'us@hcx', entity_type: 'claim', protocol_status: 'request.queued' },
      error: undefined,
    })
    expect(receiptBody(null, 'claim/on_submit', { code: 'ERR_INVALID_PAYLOAD', message: 'Bad' })).toMatchObject({ result: null, error: { code: 'ERR_INVALID_PAYLOAD' } })
  })

  it('accepts participant codes in NHCX’s form only', () => {
    expect(isParticipantCode('1000004446@hcx')).toBe(true)
    expect(isParticipantCode('1000003538')).toBe(true)
    expect(isParticipantCode('a b@hcx')).toBe(false)
    expect(isParticipantCode('<script>')).toBe(false)
  })
})

describe('settings', () => {
  const env = (values: Partial<Env>) => ({ ABDM_ENVIRONMENT: 'sandbox', ...values }) as Env
  it('defaults the sandbox hosts and never production ones', () => {
    expect(nhcxSettings(env({ PUBLIC_API_URL: 'https://api.example.com/' }))).toEqual({
      exchangeUrl: 'https://apisbx.abdm.gov.in/hcx',
      registryUrl: 'https://apisbx.abdm.gov.in/pmjay/sbxhcx/participanthcxservice',
      endpointUrl: 'https://api.example.com/nhcx',
    })
    expect(nhcxSettings(env({ ABDM_ENVIRONMENT: 'production' }))).toEqual({ exchangeUrl: null, registryUrl: null, endpointUrl: null })
  })
})
