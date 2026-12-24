import { describe, expect, it } from 'vitest'
import { abdmDate, pages, pushUrlProblem, rangeInside, readConsentNotice, readHiRequest } from '../../src/modules/abdm/consent.logic'

const detail = {
  schemaVersion: 'v3',
  consentId: 'c-1',
  patient: { id: 'ananya.sharma92@sbx' },
  careContexts: [{ patientReference: 'PT-000001', careContextReference: 'EN-000001' }, { careContextReference: '' }],
  purpose: { text: 'Care Management', code: 'CAREMGT' },
  hip: { id: 'IN2810014366' },
  hiu: { id: 'hiu-1', name: 'City Hospital' },
  requester: { name: 'Dr. Kavya Rao' },
  hiTypes: ['OPConsultation', 'Prescription'],
  permission: { accessMode: 'VIEW', dateRange: { from: '2026-01-01T00:00:00.000Z', to: '2026-12-31T23:59:59.000Z' }, dataEraseAt: '2027-01-31T00:00:00', frequency: { unit: 'HOUR', value: 1, repeats: 0 } },
}

describe('reading a consent notification', () => {
  it('reads a granted consent and keeps the detail whole', () => {
    const notice = readConsentNotice({ notification: { status: 'GRANTED', consentId: 'c-1', consentDetail: detail, signature: 'sig' } })
    expect(notice).toMatchObject({
      kind: 'granted',
      signature: 'sig',
      consent: {
        consentId: 'c-1', abhaAddress: 'ananya.sharma92@sbx', hipId: 'IN2810014366', hiTypes: ['OPConsultation', 'Prescription'],
        careContexts: [{ patientReference: 'PT-000001', careContextReference: 'EN-000001' }],
        dateFrom: new Date('2026-01-01T00:00:00Z'), eraseAt: new Date('2027-01-31T00:00:00Z'),
        purposeCode: 'CAREMGT', hiuName: 'City Hospital', requesterName: 'Dr. Kavya Rao', detail,
      },
    })
  })

  it('reads a revocation, expiry or denial by its consent id', () => {
    expect(readConsentNotice({ notification: { status: 'REVOKED', consentId: 'c-1' } })).toEqual({ kind: 'ended', status: 'revoked', consentId: 'c-1' })
    expect(readConsentNotice({ notification: { status: 'EXPIRED', consentDetail: { consentId: 'c-2' } } })).toEqual({ kind: 'ended', status: 'expired', consentId: 'c-2' })
  })

  it('refuses a consent missing what every transfer is checked against', () => {
    expect(readConsentNotice({ notification: { status: 'GRANTED', consentId: 'c-1', consentDetail: { ...detail, careContexts: [] } } }).kind).toBe('malformed')
    expect(readConsentNotice({ notification: { status: 'GRANTED', consentId: 'c-1', consentDetail: { ...detail, permission: {} } } }).kind).toBe('malformed')
    expect(readConsentNotice({ notification: { status: 'SOMETHING' } }).kind).toBe('malformed')
  })
})

describe('reading a data request', () => {
  const body = {
    transactionId: 't-1',
    hiRequest: {
      consent: { id: 'c-1' },
      dateRange: { from: '2026-03-01T00:00:00.000Z', to: '2026-06-01T00:00:00.000Z' },
      dataPushUrl: 'https://hiu.example.org/data/push',
      keyMaterial: { cryptoAlg: 'ECDH', curve: 'Curve25519', dhPublicKey: { expiry: '2026-12-21T10:00:00Z', parameters: 'Curve25519/32byte random key', keyValue: 'MIIB' }, nonce: 'bm9uY2U=' },
    },
  }

  it('reads every part the transfer needs', () => {
    const read = readHiRequest(body)
    expect(read).toEqual({ request: expect.objectContaining({ transactionId: 't-1', consentId: 'c-1', dataPushUrl: 'https://hiu.example.org/data/push', keyMaterial: expect.objectContaining({ nonce: 'bm9uY2U=', dhPublicKey: expect.objectContaining({ keyValue: 'MIIB' }) }) }) })
  })

  it('says why it cannot be served when parts are missing', () => {
    expect(readHiRequest({ ...body, hiRequest: { ...body.hiRequest, keyMaterial: {} } })).toEqual({ transactionId: 't-1', reason: expect.stringContaining('key material') })
    expect(readHiRequest({})).toEqual({ transactionId: null, reason: 'no transaction id' })
  })
})

describe('dates and ranges', () => {
  it('reads zone-less ABDM timestamps as UTC', () => {
    expect(abdmDate('2021-09-25T12:52:34.925')).toEqual(new Date('2021-09-25T12:52:34.925Z'))
    expect(abdmDate('2021-09-25T12:52:34+05:30')).toEqual(new Date('2021-09-25T07:22:34Z'))
    expect(abdmDate('nonsense')).toBeNull()
  })

  it('accepts only a requested range inside the consented one', () => {
    const consent = { from: new Date('2026-01-01'), to: new Date('2026-12-31') }
    expect(rangeInside({ from: new Date('2026-03-01'), to: new Date('2026-06-01') }, consent)).toBe(true)
    expect(rangeInside(consent, consent)).toBe(true)
    expect(rangeInside({ from: new Date('2025-12-31'), to: new Date('2026-06-01') }, consent)).toBe(false)
    expect(rangeInside({ from: new Date('2026-06-01'), to: new Date('2026-03-01') }, consent)).toBe(false)
  })
})

describe('the data push address', () => {
  it('accepts a public HTTPS address', () => {
    expect(pushUrlProblem('https://hiu.example.org/data/push')).toBeNull()
    expect(pushUrlProblem('https://203.0.113.7/push')).toBeNull()
  })

  it('refuses plain HTTP, credentials and anything inside a private network', () => {
    expect(pushUrlProblem('http://hiu.example.org/push')).toBe('not HTTPS')
    expect(pushUrlProblem('https://user:pw@hiu.example.org/push')).toBe('carries credentials')
    for (const url of ['https://localhost/x', 'https://127.0.0.1/x', 'https://10.1.2.3/x', 'https://172.16.0.1/x', 'https://192.168.1.1/x', 'https://169.254.169.254/latest', 'https://[::1]/x', 'https://[fd00::1]/x', 'https://db.internal/x']) {
      expect(pushUrlProblem(url)).not.toBeNull()
    }
    expect(pushUrlProblem('not a url')).toBe('not a URL')
  })
})

describe('pages', () => {
  it('splits entries into pages of seven', () => {
    expect(pages(Array.from({ length: 15 }, (_, i) => i)).map((page) => page.length)).toEqual([7, 7, 1])
    expect(pages([])).toEqual([])
  })
})
