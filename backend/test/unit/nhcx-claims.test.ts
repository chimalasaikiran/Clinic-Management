import { describe, expect, it } from 'vitest'
import { claimBundle, ClaimFacts, eligibilityBundle, MAX_ATTACHMENT_BYTES, readClaimAnswer, readEligibility } from '../../src/modules/nhcx/claim-bundles'

// Sandbox-style test values only.
const patient = { mrn: 'MRN-000123', fullName: 'Ananya Sharma', gender: 'female', dateOfBirth: new Date('1992-04-18T00:00:00Z'), mobile: '9845211029', abhaNumber: '91123456789012' }
const policy = { policyNumber: 'SBX-POL-001', memberId: 'MEM-77', holderName: 'Ananya Sharma', relationship: 'Self', startDate: new Date('2026-01-01T00:00:00Z'), expiryDate: new Date('2026-12-31T00:00:00Z') }
const provider = { code: 'IN2810014366', name: 'Aura Health, Madhapur' }
const payer = { code: '1000003538@hcx', name: 'Sandbox Payer' }
const claim: ClaimFacts = {
  use: 'claim',
  reference: 'CLM-000001',
  createdAt: new Date('2026-12-10T05:00:00Z'),
  invoiceDate: new Date('2026-12-09T00:00:00Z'),
  treatment: 'Physiotherapy for lower back pain',
  requestedAmount: 1800,
  preAuthRef: 'PA-123',
  practitioner: { name: 'Dr. Siddharth Verma', registration: 'TSMC-TEST-00417' },
  lines: [{ code: 'PHY-01', name: 'Physiotherapy session', quantity: 2, unitPrice: 900, total: 1800 }],
  documents: [{ kind: 'invoice', fileName: 'invoice.pdf', mimeType: 'application/pdf', data: Buffer.from('%PDF-1.4 test') }],
}

const resource = (bundle: { entry: Array<{ resource: Record<string, any> }> }, type: string) => bundle.entry.find((entry) => entry.resource.resourceType === type)!.resource

describe('NHCX bundles', () => {
  it('builds a coverage eligibility request whose references all resolve inside the bundle', () => {
    const bundle = eligibilityBundle({ patient, policy, provider, payer })
    expect(bundle).toMatchObject({ resourceType: 'Bundle', type: 'collection', meta: { profile: ['https://nrces.in/ndhm/fhir/r4/StructureDefinition/CoverageEligibilityRequestBundle'] } })
    const urls = new Set(bundle.entry.map((entry) => entry.fullUrl))
    const request = resource(bundle, 'CoverageEligibilityRequest')
    for (const reference of [request.patient.reference, request.provider.reference, request.insurer.reference, request.insurance[0].coverage.reference]) expect(urls.has(reference)).toBe(true)
    expect(resource(bundle, 'Patient').identifier[0]).toMatchObject({ value: '91-1234-5678-9012' })
    expect(bundle.entry.filter((entry) => entry.resource.resourceType === 'Organization').map((entry) => (entry.resource as Record<string, any>).identifier[0].value)).toEqual(['IN2810014366', '1000003538@hcx'])
  })

  it('builds a claim with element ids on items, the pre-auth reference, and the documents attached', () => {
    const bundle = claimBundle({ claim, patient, policy, provider, payer })
    const resourceClaim = resource(bundle, 'Claim')
    expect(resourceClaim).toMatchObject({ use: 'claim', total: { value: 1800, currency: 'INR' }, insurance: [{ focal: true, preAuthRef: ['PA-123'] }] })
    expect(resourceClaim.item).toEqual([expect.objectContaining({ id: 'item-1', sequence: 1, quantity: { value: 2 }, unitPrice: { value: 900, currency: 'INR' }, net: { value: 1800, currency: 'INR' }, careTeamSequence: [1] })])
    expect(resourceClaim.supportingInfo[1].valueAttachment).toEqual({ contentType: 'application/pdf', title: 'invoice.pdf', data: Buffer.from('%PDF-1.4 test').toString('base64') })
    expect(resource(bundle, 'Practitioner')).toMatchObject({ identifier: [{ value: 'TSMC-TEST-00417' }], name: [{ text: 'Dr. Siddharth Verma' }] })
    const preauth = resource(claimBundle({ claim: { ...claim, use: 'preauthorization', preAuthRef: null, practitioner: null, documents: [] }, patient, policy, provider, payer }), 'Claim')
    expect(preauth.use).toBe('preauthorization')
    expect(preauth.insurance[0]).not.toHaveProperty('preAuthRef')
    expect(preauth).not.toHaveProperty('careTeam')
  })

  it('refuses documents larger than one message should carry', () => {
    const big = { ...claim, documents: [{ kind: 'other', fileName: 'scan.pdf', mimeType: 'application/pdf', data: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1) }] }
    expect(() => claimBundle({ claim: big, patient, policy, provider, payer })).toThrow(expect.objectContaining({ code: 'DOCUMENTS_TOO_LARGE' }))
  })
})

const claimResponse = (fields: Record<string, unknown>) => ({ resourceType: 'Bundle', type: 'collection', entry: [{ resource: { resourceType: 'ClaimResponse', ...fields } }] })
const benefit = (value: number) => [{ category: { coding: [{ code: 'benefit' }] }, amount: { value, currency: 'INR' } }]

describe('reading the insurer’s answers', () => {
  it('reads eligibility: in force and the balance left', () => {
    const answer = readEligibility({ resourceType: 'Bundle', entry: [{ resource: { resourceType: 'CoverageEligibilityResponse', outcome: 'complete', insurance: [{ inforce: true, item: [{ benefit: [{ type: { text: 'benefit' }, allowedMoney: { value: 42000 }, usedMoney: { value: 8000 } }] }] }] } }] })
    expect(answer).toEqual({ outcome: 'complete', inforce: true, balance: 42000, note: null })
    expect(readEligibility({ resourceType: 'Bundle', entry: [] })).toBeNull()
  })

  it('decides by the workflow id first', () => {
    expect(readClaimAnswer(claimResponse({ outcome: 'queued', identifier: [{ value: 'INS-9' }] }), '25')).toMatchObject({ decision: 'acknowledged', insurerReference: 'INS-9' })
    expect(readClaimAnswer(claimResponse({ outcome: 'complete', total: benefit(1500) }), '26')).toMatchObject({ decision: 'approved', approved: 1500 })
    expect(readClaimAnswer(claimResponse({ outcome: 'partial', processNote: [{ text: 'Send the X-ray report' }] }), '27')).toMatchObject({ decision: 'query', note: 'Send the X-ray report' })
    // A rejection may come as "complete" (the docs disagree): the workflow id settles it.
    expect(readClaimAnswer(claimResponse({ outcome: 'complete', disposition: 'Not covered' }), '291')).toMatchObject({ decision: 'rejected', note: 'Not covered' })
    expect(readClaimAnswer(claimResponse({ outcome: 'complete', total: benefit(900), preAuthRef: 'PA-77' }), '21')).toMatchObject({ decision: 'approved', approved: 900, preAuthRef: 'PA-77' })
  })

  it('without a workflow id, moves only when the outcome and amount agree', () => {
    expect(readClaimAnswer(claimResponse({ outcome: 'queued' }), null).decision).toBe('acknowledged')
    expect(readClaimAnswer(claimResponse({ outcome: 'complete', total: benefit(1200) }), null).decision).toBe('approved')
    expect(readClaimAnswer(claimResponse({ outcome: 'error', error: [{ code: { text: 'Policy lapsed' } }] }), null)).toMatchObject({ decision: 'rejected', note: 'Policy lapsed' })
    // "complete" with no approved amount could be either: it is refused, never guessed.
    expect(() => readClaimAnswer(claimResponse({ outcome: 'complete' }), null)).toThrow(expect.objectContaining({ code: 'UNCLEAR_ANSWER' }))
    expect(() => readClaimAnswer(claimResponse({ outcome: 'complete' }), '26')).toThrow(expect.objectContaining({ code: 'NO_APPROVED_AMOUNT' }))
    expect(() => readClaimAnswer({ resourceType: 'Bundle', entry: [] }, '26')).toThrow(expect.objectContaining({ code: 'NO_CLAIM_RESPONSE' }))
  })
})
