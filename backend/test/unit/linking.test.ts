import { describe, expect, it } from 'vitest'
import {
  abhaNumberValue, Candidate, LINK_TOKEN_DAYS, linkTokenExpiry, matchDiscovery, namesMatch, newOtp, otpHash, otpMatches, patientGroups, readConfirm, readDiscover, readInit, tenDigits,
} from '../../src/modules/abdm/linking.logic'

const KEY = Buffer.alloc(32, 7)

describe('patient groups for ABDM', () => {
  it('lists each record type once, with every visit that holds it and a matching count', () => {
    const groups = patientGroups({ reference: 'PT-000001', display: 'Ananya Sharma' }, [
      { reference: 'EN-000001', display: 'Consultation · 1 Dec 2026', hiTypes: ['OPConsultation', 'Prescription'] },
      { reference: 'EN-000002', display: 'Follow-up · 8 Dec 2026', hiTypes: ['OPConsultation'] },
    ])
    expect(groups).toEqual([
      { referenceNumber: 'PT-000001', display: 'Ananya Sharma', hiType: 'OPConsultation', count: 2, careContexts: [{ referenceNumber: 'EN-000001', display: 'Consultation · 1 Dec 2026' }, { referenceNumber: 'EN-000002', display: 'Follow-up · 8 Dec 2026' }] },
      { referenceNumber: 'PT-000001', display: 'Ananya Sharma', hiType: 'Prescription', count: 1, careContexts: [{ referenceNumber: 'EN-000001', display: 'Consultation · 1 Dec 2026' }] },
    ])
    for (const group of groups) expect(group.count).toBe(group.careContexts.length)
  })

  it('sends the ABHA number as its 14 digits, or not at all', () => {
    expect(abhaNumberValue('91-1234-5678-9012')).toBe(91123456789012)
    expect(abhaNumberValue('1234')).toBeUndefined()
    expect(abhaNumberValue(null)).toBeUndefined()
  })
})

describe('link token expiry', () => {
  const issuedAt = new Date('2026-12-20T00:00:00Z')
  const jwt = (payload: object) => `x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.y`

  it('reads the expiry from a JWT', () => {
    expect(linkTokenExpiry(jwt({ exp: 1_800_000_000 }), issuedAt)).toEqual(new Date(1_800_000_000_000))
  })

  it('falls back to six months for an opaque token or a past expiry', () => {
    const sixMonths = new Date(issuedAt.getTime() + LINK_TOKEN_DAYS * 86_400_000)
    expect(linkTokenExpiry('opaque-token', issuedAt)).toEqual(sixMonths)
    expect(linkTokenExpiry(jwt({ exp: 1_000 }), issuedAt)).toEqual(sixMonths)
    expect(linkTokenExpiry('a.!!!.b', issuedAt)).toEqual(sixMonths)
  })
})

describe('reading ABDM requests', () => {
  it('reads a discovery, taking the mobile only from verified identifiers', () => {
    const request = readDiscover({
      requestId: 'r', transactionId: 'f901b782-bfdf-4224-9f8d-da2cadc20c0d',
      patient: { id: 'ananya@sbx', name: 'Ananya Sharma', gender: 'f', yearOfBirth: 1992, verifiedIdentifiers: [{ type: 'MOBILE', value: '+91-9845211029' }], unverifiedIdentifiers: [{ type: 'MR', value: 'pt-000001' }] },
      hipId: 'IN2810014366',
    })
    expect(request).toEqual({ transactionId: 'f901b782-bfdf-4224-9f8d-da2cadc20c0d', abhaAddress: 'ananya@sbx', name: 'Ananya Sharma', gender: 'F', yearOfBirth: 1992, mobile: '9845211029', mrn: 'pt-000001' })
    expect(readDiscover({ patient: { unverifiedIdentifiers: [{ type: 'MOBILE', value: '9845211029' }] } }).mobile).toBeNull()
  })

  it('normalises Indian mobile numbers', () => {
    expect(tenDigits('09845211029')).toBe('9845211029')
    expect(tenDigits('919845211029')).toBe('9845211029')
    expect(tenDigits('12345')).toBeNull()
    expect(tenDigits('1234567890')).toBeNull()
  })

  it('reads the chosen care contexts on init, once each', () => {
    const init = readInit({ transactionId: 't', abhaAddress: 'ananya@sbx', patient: [{ referenceNumber: 'PT-1', careContexts: [{ referenceNumber: 'EN-1' }, { referenceNumber: 'EN-2' }] }, { referenceNumber: 'PT-1', careContexts: [{ referenceNumber: 'EN-1' }] }] })
    expect(init).toEqual({ transactionId: 't', abhaAddress: 'ananya@sbx', references: ['EN-1', 'EN-2'] })
  })

  it('reads a confirmation', () => {
    expect(readConfirm({ requestId: 'r', confirmation: { linkRefNumber: 'abc', token: '123456' } })).toEqual({ linkReference: 'abc', token: '123456' })
    expect(readConfirm({})).toEqual({ linkReference: null, token: null })
  })
})

describe('matching a discovery to one patient', () => {
  const ananya: Candidate = { id: 'p1', mrn: 'PT-000001', fullName: 'Ananya Sharma', gender: 'female', dateOfBirth: new Date('1992-04-18'), mobile: '9845211029', altMobile: null }
  const request = { transactionId: 't', abhaAddress: 'ananya@sbx', name: 'Ananya Sharma', gender: 'F', yearOfBirth: 1992, mobile: '9845211029', mrn: null }

  it('matches on mobile, gender, name and a year of birth within five', () => {
    expect(matchDiscovery(request, [ananya])).toEqual({ patient: ananya, matchedBy: ['MOBILE'] })
    expect(matchDiscovery({ ...request, yearOfBirth: 1997 }, [ananya])?.patient.id).toBe('p1')
    expect(matchDiscovery({ ...request, yearOfBirth: 1998 }, [ananya])).toBeNull()
    expect(matchDiscovery({ ...request, gender: 'M' }, [ananya])).toBeNull()
    expect(matchDiscovery({ ...request, name: 'Priya Sharma' }, [ananya])).toBeNull()
  })

  it('matches on the record number too, and says so', () => {
    expect(matchDiscovery({ ...request, mobile: null, mrn: 'pt-000001' }, [ananya])?.matchedBy).toEqual(['MR'])
    expect(matchDiscovery({ ...request, mrn: 'PT-000001' }, [ananya])?.matchedBy).toEqual(['MOBILE', 'MR'])
  })

  it('offers nothing when two people fit, or when details are missing', () => {
    const sister = { ...ananya, id: 'p2', mrn: 'PT-000002', dateOfBirth: new Date('1994-01-01') }
    expect(matchDiscovery(request, [ananya, sister])).toBeNull()
    expect(matchDiscovery({ ...request, yearOfBirth: null }, [ananya])).toBeNull()
  })

  it('compares names loosely but not too loosely', () => {
    expect(namesMatch('Ananya Sharma', 'ANANYA  SHARMA')).toBe(true)
    expect(namesMatch('Ananya Devi Sharma', 'Ananya Sharma')).toBe(true)
    expect(namesMatch('Ananya Sharma', 'Ananya')).toBe(false)
    expect(namesMatch('A. Sharma', 'Ananya Sharma')).toBe(false)
    expect(namesMatch('', 'Ananya Sharma')).toBe(false)
  })
})

describe('the linking code', () => {
  const reference = 'd353b782-bfdf-4224-9f8d-da2cadc20c0d'

  it('is six digits', () => {
    for (let i = 0; i < 50; i++) expect(newOtp()).toMatch(/^\d{6}$/)
  })

  it('is checked against a keyed hash bound to the link reference', () => {
    const stored = otpHash(KEY, reference, '042917')
    expect(stored).toMatch(/^[0-9a-f]{64}$/)
    expect(stored).not.toContain('042917')
    expect(otpMatches(KEY, reference, '042917', stored)).toBe(true)
    expect(otpMatches(KEY, reference, '042918', stored)).toBe(false)
    expect(otpMatches(KEY, 'another-reference', '042917', stored)).toBe(false)
    expect(otpMatches(Buffer.alloc(32, 8), reference, '042917', stored)).toBe(false)
    expect(otpMatches(KEY, reference, '42917a', stored)).toBe(false)
  })
})
