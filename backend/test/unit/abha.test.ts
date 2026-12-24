import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { AbhaClient } from '../../src/modules/abha/abha.client'
import {
  abhaAddressRules,
  addressMethods,
  consentProblem,
  ENROLMENT_DECLARATIONS,
  formatAbhaNumber,
  isAadhaar,
  isAbhaAddressLocal,
  isMobile,
  matchShare,
  maskedMobile,
  MatchCandidate,
  missingForRegistration,
  readAccounts,
  readEnrolment,
  readMobileSearch,
  readProfile,
  readShare,
  RESEND_LIMIT_MESSAGE,
  resendGate,
  titleFor,
} from '../../src/modules/abha/abha.logic'

const allDeclared = Object.fromEntries(ENROLMENT_DECLARATIONS.map((item) => [item.id, item.required]))
const fullConsent = { agreedToTerms: true, declarations: allDeclared, workerConfirmed: true, beneficiaryConfirmed: true }

describe('identifiers', () => {
  it('takes 12 Aadhaar digits and 10 mobile digits, nothing else', () => {
    expect(isAadhaar('123412341234')).toBe(true)
    for (const bad of ['12341234123', '1234123412345', '12341234123a', '1234-1234-1234']) expect(isAadhaar(bad)).toBe(false)
    expect(isMobile('9876543210')).toBe(true)
    expect(isMobile('987654321')).toBe(false)
  })

  it('writes ABHA numbers with their dashes, and refuses anything but 14 digits', () => {
    expect(formatAbhaNumber('91123456789012')).toBe('91-1234-5678-9012')
    expect(formatAbhaNumber('91-1234-5678-9012')).toBe('91-1234-5678-9012')
    expect(formatAbhaNumber('91-XXXX-XXXX-9012')).toBeNull()
    expect(formatAbhaNumber(91123456789012)).toBeNull()
  })

  it('checks an ABHA address against each printed rule', () => {
    expect(isAbhaAddressLocal('ravi.kumar_91')).toBe(true)
    const failed = (local: string) => abhaAddressRules(local).filter((rule) => !rule.ok).map((rule) => rule.id)
    expect(failed('ravi')).toEqual(['length'])
    expect(failed('ravi..kumar')).toContain('characters')
    expect(failed('.ravikumar')).toContain('edges')
    expect(failed('9ravikumar')).toEqual(['start'])
    expect(failed('9876543210')).toEqual(expect.arrayContaining(['start', 'mobile']))
  })
})

describe('enrolment consent', () => {
  it('needs the terms, every required declaration and both confirmations', () => {
    expect(consentProblem(fullConsent)).toBeNull()
    expect(consentProblem({ ...fullConsent, agreedToTerms: false })).toMatch(/terms and conditions/)
    expect(consentProblem({ ...fullConsent, declarations: { ...allDeclared, sharing: false } })).toMatch(/Every declaration/)
    expect(consentProblem({ ...fullConsent, beneficiaryConfirmed: false })).toMatch(/Both confirmations/)
  })

  it('keeps the other-document declaration unticked in an Aadhaar flow', () => {
    expect(consentProblem({ ...fullConsent, declarations: { ...allDeclared, other_document: true } })).toMatch(/not offered here/)
  })

  it('shows a private entity’s consent without the word government', () => {
    expect(ENROLMENT_DECLARATIONS.map((item) => item.text).join(' ')).not.toMatch(/government/i)
  })
})

describe('OTP sends', () => {
  const sent = new Date('2026-12-19T09:00:00Z')

  it('waits 60 seconds before a resend, then allows two', () => {
    expect(resendGate({ otpSends: 1, resends: 0, lastOtpAt: sent }, new Date('2026-12-19T09:00:45Z'))).toMatchObject({ ok: false, code: 'OTP_RESEND_WAIT', retryAfterSeconds: 15 })
    expect(resendGate({ otpSends: 1, resends: 0, lastOtpAt: sent }, new Date('2026-12-19T09:01:00Z'))).toEqual({ ok: true })
    expect(resendGate({ otpSends: 2, resends: 1, lastOtpAt: sent }, new Date('2026-12-19T09:05:00Z'))).toEqual({ ok: true })
  })

  it('refuses a third resend with the message the test case quotes', () => {
    expect(resendGate({ otpSends: 3, resends: 2, lastOtpAt: sent }, new Date('2026-12-19T10:00:00Z'))).toEqual({ ok: false, code: 'OTP_RESEND_LIMIT', message: RESEND_LIMIT_MESSAGE })
  })

  it('takes the masked mobile from ABDM’s message, never from what was typed', () => {
    expect(maskedMobile('OTP sent to Aadhaar registered mobile number ending with ******1234')).toBe('******1234')
    expect(maskedMobile('OTP sent successfully')).toBeNull()
  })
})

describe('reading ABDM answers', () => {
  it('reads an enrolment profile, including an Aadhaar that already holds an ABHA', () => {
    const enrolment = readEnrolment({
      message: 'This account already exist',
      txnId: 'txn-1',
      isNew: false,
      tokens: { token: 'x-token', expiresIn: 1800, refreshToken: 'r-token' },
      ABHAProfile: { firstName: 'Ravi', middleName: '', lastName: 'Kumar', dob: '07-03-1990', gender: 'M', mobile: '9876543210', phrAddress: ['ravi.kumar@sbx'], ABHANumber: '91-1234-5678-9012', pinCode: '500081', stateName: 'TELANGANA', districtName: 'Hyderabad', address: 'Plot 4, Madhapur' },
    })
    expect(enrolment).toMatchObject({ txnId: 'txn-1', isNew: false, token: 'x-token' })
    expect(enrolment.profile).toMatchObject({ abhaNumber: '91-1234-5678-9012', abhaAddress: 'ravi.kumar@sbx', name: 'Ravi Kumar', gender: 'male', dateOfBirth: '1990-03-07', mobile: '9876543210', pinCode: '500081', addressLine: 'Plot 4, Madhapur', state: 'TELANGANA' })
  })

  it('never fills in a missing day or month of birth', () => {
    expect(readProfile({ yearOfBirth: '1990', gender: 'F' })).toMatchObject({ dateOfBirth: null, yearOfBirth: 1990, gender: 'female' })
    expect(readProfile({ yearOfBirth: '1990', monthOfBirth: '2', dayOfBirth: '30' }).dateOfBirth).toBeNull()
    expect(readProfile({ yearOfBirth: '1990', monthOfBirth: '2', dayOfBirth: '3' }).dateOfBirth).toBe('1990-02-03')
  })

  it('reads every account a verification returns, and the list a mobile search returns', () => {
    expect(readAccounts({ accounts: [{ ABHANumber: '91-1234-5678-9012', preferredAbhaAddress: 'a@sbx', name: 'A' }, { ABHANumber: '91-1234-5678-0000', name: 'B' }] })).toHaveLength(2)
    expect(readAccounts({ message: 'ok' })).toEqual([])
    const search = readMobileSearch([{ txnId: 'search-1', ABHA: [{ index: 1, ABHANumber: 'xx-xxxx-xxxx-9012', name: 'Ravi Kumar', gender: 'M', kycVerified: 'true', authMethods: ['MOBILE_OTP'] }] }])
    expect(search).toMatchObject({ txnId: 'search-1', accounts: [{ index: 1, abhaNumber: 'xx-xxxx-xxxx-9012', name: 'Ravi Kumar', kycVerified: true }] })
  })

  it('offers only the OTP methods an ABHA address lists', () => {
    expect(addressMethods({ authMethods: ['MOBILE_OTP', 'PASSWORD'] })).toEqual(['abdm'])
    expect(addressMethods({ authMethods: ['AADHAAR_OTP', 'MOBILE_OTP'] })).toEqual(['aadhaar', 'abdm'])
    expect(addressMethods({})).toEqual([])
  })

  it('reads a Scan & Share profile and its counter', () => {
    const share = readShare({ intent: 'PROFILE_SHARE', metaData: { hipId: 'IN2810014366', context: 'OPD1' }, profile: { patient: { abhaNumber: '91123456789012', abhaAddress: 'ravi.kumar@sbx', name: 'Ravi Kumar', gender: 'M', dayOfBirth: '7', monthOfBirth: '3', yearOfBirth: '1990', phoneNumber: '+91-9876543210', address: { line: 'Plot 4', district: 'Hyderabad', state: 'TELANGANA', pincode: '500081' } } } })
    expect(share.context).toBe('OPD1')
    expect(share.profile).toMatchObject({ abhaNumber: '91-1234-5678-9012', mobile: '9876543210', dateOfBirth: '1990-03-07', pinCode: '500081', district: 'Hyderabad' })
  })
})

describe('matching a shared profile', () => {
  const profile = readProfile({ ABHANumber: '91-1234-5678-9012', abhaAddress: 'ravi.kumar@sbx', name: 'Ravi Kumar', gender: 'M', dob: '07-03-1990', mobile: '9876543210' })
  const record = (id: string, overrides: Partial<MatchCandidate> = {}): MatchCandidate => ({ id, fullName: 'Ravi Kumar', mobile: '9876543210', gender: 'male', dateOfBirth: '1990-03-07', abhaNumber: null, linkedAbha: null, ...overrides })

  it('matches on a verified ABHA link alone', () => {
    expect(matchShare(profile, [record('a', { fullName: 'R. Kumar', linkedAbha: '91-1234-5678-9012' })])).toEqual({ kind: 'matched', patientId: 'a', by: 'abha' })
  })

  it('matches one record whose name, mobile, gender and birth date agree', () => {
    expect(matchShare(profile, [record('a', { fullName: 'ravi  KUMAR' }), record('b', { fullName: 'Sita Kumar', gender: 'female' })])).toEqual({ kind: 'matched', patientId: 'a', by: 'details' })
  })

  it('leaves a near match or two matches to the desk instead of guessing', () => {
    expect(matchShare(profile, [record('a'), record('b')])).toMatchObject({ kind: 'uncertain' })
    expect(matchShare(profile, [record('a', { dateOfBirth: '1991-03-07' })])).toMatchObject({ kind: 'uncertain' })
  })

  it('never matches a record linked to a different ABHA, and treats a family member on the same mobile as new', () => {
    expect(matchShare(profile, [record('a', { linkedAbha: '91-0000-0000-0001' })])).toEqual({ kind: 'new' })
    expect(matchShare(profile, [record('a', { fullName: 'Sita Kumar', gender: 'female' })])).toEqual({ kind: 'new' })
  })

  it('reports what a new record would lack, and picks a title from gender and age', () => {
    expect(missingForRegistration(readProfile({ name: 'A', gender: 'M', yearOfBirth: '1990' }))).toEqual(['full date of birth', '10-digit mobile number', 'PIN code'])
    expect(titleFor('male', '1990-03-07', '2026-12-19')).toBe('Mr.')
    expect(titleFor('male', '2012-03-07', '2026-12-19')).toBe('Master')
    expect(titleFor('female', '2026-06-01', '2026-12-19')).toBe('Baby')
    expect(titleFor('other', '1990-03-07', '2026-12-19')).toBeNull()
  })
})

describe('ABHA field encryption', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const der = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const fakeGateway = (algorithm: string) => {
    let certificateCalls = 0
    const gateway = {
      settings: { configured: true, key: Buffer.alloc(32), abhaUrl: 'https://abhasbx.abdm.gov.in' },
      send: async () => {
        certificateCalls++
        return { status: 200, body: { publicKey: der, encryptionAlgorithm: algorithm }, requestId: 'r' }
      },
      invalidate: () => undefined,
    }
    return { gateway, calls: () => certificateCalls }
  }

  it('encrypts with RSA-OAEP and SHA-1, as the certificate names, and caches the certificate', async () => {
    const { gateway, calls } = fakeGateway('RSA/ECB/OAEPWithSHA-1AndMGF1Padding')
    const client = new AbhaClient(gateway as never, {} as never)
    const cipher = await client.encrypt('123412341234')
    expect(privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, Buffer.from(cipher, 'base64')).toString()).toBe('123412341234')
    await client.encrypt('654321')
    expect(calls()).toBe(1)
  })

  it('refuses to encrypt with an algorithm it does not recognise', async () => {
    const client = new AbhaClient(fakeGateway('RSA/ECB/PKCS1Padding').gateway as never, {} as never)
    await expect(client.encrypt('123412341234')).rejects.toMatchObject({ code: 'ABHA_ALGORITHM_UNSUPPORTED' })
  })
})
