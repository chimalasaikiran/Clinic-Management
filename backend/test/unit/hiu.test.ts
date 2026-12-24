import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { maskPushSecret } from '../../src/app.factory'
import {
  checksumMatches, consentRequestBody, pagesComplete, readConsentNews, readFetchedConsent, readPushedPage, summariseBundle,
} from '../../src/modules/abdm/hiu.logic'

const md5 = (text: string) => createHash('md5').update(text)

describe('consent request body', () => {
  it('asks for care management with the doctor’s registration and the chosen window', () => {
    const body = consentRequestBody({
      facilityId: 'IN2810014366', abhaAddress: 'ananya.sharma92@sbx', hiTypes: ['OPConsultation'], requesterName: 'Siddharth Verma', requesterRegNo: 'TSMC-TEST-00417',
      dateFrom: new Date('2024-01-01T00:00:00Z'), dateTo: new Date('2025-01-01T00:00:00Z'), eraseAt: new Date('2025-02-01T00:00:00Z'),
    }, new Date('2025-01-10T00:00:00Z'))
    expect(body).toEqual({
      timestamp: '2025-01-10T00:00:00.000Z',
      consent: {
        purpose: { code: 'CAREMGT', text: 'Care Management', refUri: 'http://terminology.hl7.org/ValueSet/v3-PurposeOfUse' },
        patient: { id: 'ananya.sharma92@sbx' },
        hiu: { id: 'IN2810014366' },
        requester: { name: 'Siddharth Verma', identifier: { type: 'REGNO', value: 'TSMC-TEST-00417', system: 'https://www.mciindia.org' } },
        hiTypes: ['OPConsultation'],
        permission: { accessMode: 'VIEW', dateRange: { from: '2024-01-01T00:00:00.000Z', to: '2025-01-01T00:00:00.000Z' }, dataEraseAt: '2025-02-01T00:00:00.000Z', frequency: { unit: 'HOUR', value: 1, repeats: 0 } },
      },
    })
  })
})

describe('reading ABDM’s answers', () => {
  it('reads the same news from a notification and from a status answer', () => {
    expect(readConsentNews({ notification: { consentRequestId: 'cr-1', status: 'granted', consentArtefacts: [{ id: 'a-1' }, { id: 'a-2' }, {}] } }))
      .toEqual({ consentRequestId: 'cr-1', status: 'GRANTED', artefactIds: ['a-1', 'a-2'] })
    expect(readConsentNews({ consentRequest: { id: 'cr-1', status: 'DENIED' } })).toEqual({ consentRequestId: 'cr-1', status: 'DENIED', artefactIds: [] })
    expect(readConsentNews({ notification: { status: 'MAYBE' } })).toEqual({ problem: 'unknown status MAYBE' })
  })

  it('reads a fetched consent with its signature either inside or beside the detail', () => {
    const detail = {
      consentId: 'a-1', patient: { id: 'ananya.sharma92@sbx' }, hip: { id: 'IN0410000183', name: 'Sandbox City Hospital' }, hiTypes: ['OPConsultation', 7],
      careContexts: [{ careContextReference: 'OPD-1' }, { patientReference: 'x' }],
      permission: { dateRange: { from: '2024-01-01T00:00:00', to: '2025-01-01T00:00:00Z' }, dataEraseAt: '2025-02-01T00:00:00Z' },
    }
    expect(readFetchedConsent({ consent: { status: 'GRANTED', consentDetail: { ...detail, signature: 'inside' } } })).toMatchObject({
      status: 'GRANTED', consentId: 'a-1', hipId: 'IN0410000183', hipName: 'Sandbox City Hospital', hiTypes: ['OPConsultation'], careContexts: ['OPD-1'],
      dateFrom: new Date('2024-01-01T00:00:00Z'), eraseAt: new Date('2025-02-01T00:00:00Z'), signature: 'inside',
    })
    expect(readFetchedConsent({ consent: { consentDetail: detail, signature: 'beside' } })).toMatchObject({ signature: 'beside' })
    expect(readFetchedConsent({ consent: {} })).toEqual({ problem: 'no consent detail' })
  })
})

describe('pushed pages', () => {
  const page = { pageNumber: 1, pageCount: 2, transactionId: 't-1', keyMaterial: { dhPublicKey: { keyValue: 'KEY' }, nonce: 'NONCE' }, entries: [{ content: 'abc', checksum: 'c', careContextReference: 'OPD-1' }] }

  it('reads a well-formed page', () => {
    expect(readPushedPage(page)).toEqual({ pageNumber: 1, pageCount: 2, transactionId: 't-1', senderPublicKey: 'KEY', senderNonce: 'NONCE', entries: [{ content: 'abc', checksum: 'c', careContextReference: 'OPD-1' }] })
  })

  it('refuses pages that cannot be part of a real transfer', () => {
    expect(readPushedPage({ ...page, pageNumber: 3 })).toEqual({ problem: 'Invalid page number or page count' })
    expect(readPushedPage({ ...page, pageCount: 1.5 })).toEqual({ problem: 'Invalid page number or page count' })
    expect(readPushedPage({ ...page, keyMaterial: {} })).toEqual({ problem: 'Invalid key material' })
    expect(readPushedPage({ ...page, entries: [{ link: 'https://elsewhere.example/doc', careContextReference: 'OPD-1' }] })).toEqual({ problem: 'An entry has no content or care context reference' })
    expect(readPushedPage({ ...page, entries: Array.from({ length: 51 }, () => page.entries[0]) })).toEqual({ problem: 'Too many entries on one page' })
  })

  it('counts a page pushed twice once', () => {
    expect(pagesComplete([1, 1], 2)).toBe(false)
    expect(pagesComplete([2, 1, 2], 2)).toBe(true)
  })

  it('compares checksums as hex or base64 MD5, and leaves placeholders unknown', () => {
    expect(checksumMatches('doc', md5('doc').digest('hex'))).toBe(true)
    expect(checksumMatches('doc', md5('doc').digest('hex').toUpperCase())).toBe(true)
    expect(checksumMatches('doc', md5('doc').digest('base64'))).toBe(true)
    expect(checksumMatches('doc', md5('other').digest('hex'))).toBe(false)
    expect(checksumMatches('doc', 'string')).toBeNull()
    expect(checksumMatches('doc', null)).toBeNull()
  })
})

describe('received documents', () => {
  it('reads the type from the Composition code, else its title, and refuses what is not a document', () => {
    const doc = (type: object, title: string) => ({ resourceType: 'Bundle', timestamp: '2025-01-01T00:00:00Z', entry: [{ resource: { resourceType: 'Composition', type, title, date: '2025-03-14T10:00:00+05:30' } }] })
    expect(summariseBundle(doc({ coding: [{ code: '373942005' }] }, 'Summary'))).toEqual({ hiType: 'DischargeSummary', title: 'Summary', recordDate: new Date('2025-03-14T04:30:00Z') })
    expect(summariseBundle(doc({ coding: [{ code: 'local' }] }, 'Wellness Record'))).toMatchObject({ hiType: 'WellnessRecord' })
    expect(summariseBundle(doc({}, 'Something else'))).toMatchObject({ hiType: null, title: 'Something else' })
    expect(summariseBundle({ resourceType: 'Patient' })).toBeNull()
  })
})

describe('request logs', () => {
  it('masks the data push secret', () => {
    expect(maskPushSecret('/abdm/hiu/data-push/AbC123_-xyz?x=1')).toBe('/abdm/hiu/data-push/[redacted]?x=1')
    expect(maskPushSecret('/v1/patients')).toBe('/v1/patients')
  })
})
