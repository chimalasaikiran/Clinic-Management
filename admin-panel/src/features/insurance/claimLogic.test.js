import { describe, expect, it } from 'vitest'
import { apiClaim, apiOptions, apiPolicy } from '../../test/fixtures/insuranceApi'
import { amountOf, claimCsv, documentFileError, policyEvent, policyRequest, policyStatus, policyValues, statusRequest, statusValues, validateClaim, validatePolicy, validateStatus } from './claimLogic'
import { startingValues, withPolicy } from './claimValues'

const TODAY = '2026-12-16'

describe('policies', () => {
  it('checks required fields, dates and cover', () => {
    expect(Object.keys(validatePolicy(policyValues()))).toEqual(['insurerId', 'policyNumber', 'holderName', 'startDate', 'expiryDate', 'policyType', 'sumInsured'])
    const values = policyValues(apiPolicy())
    expect(validatePolicy(values)).toEqual({})
    expect(validatePolicy({ ...values, expiryDate: '2025-12-31' })).toEqual({ expiryDate: 'The expiry date must not be before the start date.' })
    expect(validatePolicy({ ...values, availableCover: '500001' })).toEqual({ availableCover: 'Available cover cannot be more than the sum insured.' })
  })

  it('sends numbers and empty fields the way the API expects', () => {
    expect(policyRequest({ ...policyValues(apiPolicy({ tpa: null, availableCover: null, memberId: null })), policyNumber: ' SH-1 ' })).toMatchObject({ tpaId: null, memberId: null, availableCover: null, sumInsured: 500000, policyNumber: 'SH-1' })
  })

  it('shows an expired policy as expired even when it was verified', () => {
    expect(policyStatus(apiPolicy({ verification: 'verified', expired: true })).label).toBe('Expired')
    expect(policyStatus(apiPolicy({ verification: 'verified' })).label).toBe('Verified')
    expect(policyStatus(apiPolicy()).label).toBe('Verification pending')
  })

  it('names what changed in the history', () => {
    expect(policyEvent({ action: 'insurance.policy_updated', details: { changed: ['sumInsured', 'expiryDate'] } })).toBe('Details changed: sum insured, expiry date')
    expect(policyEvent({ action: 'insurance.policy_document_added', details: { kind: 'card_front' } })).toBe('Document added: Insurance card – front')
  })
})

describe('claims', () => {
  it('fills in the only policy and agreement that can be used', () => {
    const options = apiOptions()
    const values = startingValues(options)
    expect(values).toMatchObject({ policyId: 'pol-1', agreementId: 'a-1', method: '', requestedAmount: '', practitionerId: 'dr-1', treatment: 'Physiotherapy consultation, X-ray' })
    expect(withPolicy({ ...values, policyId: 'pol-0' }, options)).toMatchObject({ agreementId: '', method: '', requestedAmount: '' })
  })

  it('refuses an expired policy, an ended agreement and too high an amount', () => {
    const options = apiOptions()
    const values = { ...startingValues(options), method: 'cashless', requestedAmount: '8000' }
    expect(validateClaim(values, options)).toEqual({})
    expect(validateClaim({ ...values, requestedAmount: '8000.01' }, options).requestedAmount).toBe('At most ₹8,000.00 can be claimed this way.')
    expect(validateClaim({ ...values, agreementId: 'a-0' }, options).agreementId).toBe('The agreement is not active.')
    expect(validateClaim({ ...values, policyId: 'pol-0' }, options).policyId).toBe('This policy has expired.')
  })

  it('asks each status for its details', () => {
    const draft = apiClaim()
    const check = (to, claim, patch = {}) => validateStatus(to, { ...statusValues(claim, TODAY), ...patch }, claim, TODAY)
    expect(check('submitted', draft)).toEqual({ insurerReference: 'Enter the insurer or TPA reference.' })
    expect(check('submitted', draft, { tpaReference: 'MA-1', submittedOn: '2026-12-17' })).toEqual({ submittedOn: 'The date cannot be in the future.' })
    const submitted = apiClaim({ status: 'submitted', submittedOn: '2026-12-01' })
    expect(check('approved', submitted)).toEqual({})
    expect(check('approved', submitted, { approvedAmount: '8001', decidedOn: '2026-11-30' })).toEqual({ approvedAmount: 'This cannot be more than the ₹8,000.00 requested.', decidedOn: 'The approval cannot be before the submission.' })
    const approved = apiClaim({ status: 'approved', submittedOn: '2026-12-01', decidedOn: '2026-12-05', approvedAmount: 7000 })
    expect(check('settled', approved, { settlementReference: 'UTR-1', settledAmount: '6300' })).toHaveProperty('remarks')
    expect(check('settled', approved, { settlementReference: 'UTR-1', settledAmount: '6300', remarks: 'TDS' })).toEqual({})
  })

  it('keeps the first submission date when a claim is sent again', () => {
    const claim = apiClaim({ status: 'query', submittedOn: '2026-12-01', insurerReference: 'STAR-1', version: 3 })
    expect(statusRequest('submitted', statusValues(claim, TODAY), claim)).toEqual({ to: 'submitted', version: 3, remarks: '', insurerReference: 'STAR-1', tpaReference: null })
  })

  it('exports one row per claim', () => {
    const [headings, row] = claimCsv([apiClaim()])
    expect(row).toHaveLength(headings.length)
    expect(row.slice(0, 5)).toEqual(['CLM-000001', 'Ananya Sharma', 'PT-000184', 'Star Health', 'Medi Assist'])
  })
})

it('reads amounts with at most two decimals', () => {
  expect([amountOf('8054.10'), amountOf('0'), amountOf('1.005'), amountOf('-5'), amountOf('1e5'), amountOf('')]).toEqual([8054.1, 0, null, null, null, null])
})

it('accepts PDFs and images within their limits', () => {
  const file = (type, size) => ({ type, size })
  expect(documentFileError(file('application/pdf', 6 * 1024 * 1024))).toBe('')
  expect(documentFileError(file('image/png', 6 * 1024 * 1024))).toBe('An image can be at most 5 MB.')
  expect(documentFileError(file('application/zip', 10))).toBe('Choose a PDF, JPG, PNG or WebP file.')
})
