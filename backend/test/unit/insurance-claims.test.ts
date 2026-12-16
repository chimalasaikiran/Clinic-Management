import { describe, expect, it } from 'vitest'
import { AgreementFacts, agreementIssues, canMove, claimableAmount, claimMethods, claimTotals, coveredAmount, maskNumber, PolicyFacts, policyIssues, sniffDocument } from '../../src/modules/insurance/claims.logic'
import { claimStatusSchema, createPolicySchema } from '../../src/modules/insurance/insurance.schemas'

const TODAY = '2026-12-16'
const policy = (overrides: Partial<PolicyFacts> = {}): PolicyFacts => ({ insurerId: 'star', tpaId: null, startDate: '2026-01-01', expiryDate: '2026-12-31', cashless: true, reimbursement: true, archived: false, ...overrides })
const agreement = (overrides: Partial<AgreementFacts> = {}): AgreementFacts => ({
  insurerId: 'star', tpaId: null, status: 'active', startDate: '2026-01-01', endDate: '2026-12-31', branchIds: ['main'], coverage: ['opd'], methods: ['cashless', 'reimbursement'], ...overrides,
})
const lines = [
  { category: 'Consultation', total: 100000 },
  { category: 'Diagnostic & Lab', total: 50000 },
  { category: 'Consumables & Supplies', total: 10000 },
]
const invoice = { branchId: 'main', date: '2026-12-10', balance: 160000, lines }

describe('claim status', () => {
  it('follows draft → submitted → query → decision → settled and nothing else', () => {
    expect(canMove('draft', 'submitted')).toBe(true)
    expect(canMove('submitted', 'query')).toBe(true)
    expect(canMove('query', 'submitted')).toBe(true)
    expect(canMove('query', 'approved')).toBe(true)
    expect(canMove('approved', 'settled')).toBe(true)
    expect(canMove('draft', 'approved')).toBe(false)
    expect(canMove('submitted', 'settled')).toBe(false)
    expect(canMove('rejected', 'submitted')).toBe(false)
    expect(canMove('settled', 'approved')).toBe(false)
  })
})

describe('what can be claimed', () => {
  it('adds up the covered services, with consumables only alongside them', () => {
    expect(coveredAmount(lines, ['opd'])).toBe(110000)
    expect(coveredAmount(lines, ['opd', 'diagnostics'])).toBe(160000)
    expect(coveredAmount(lines, ['daycare'])).toBe(0)
    expect(coveredAmount([{ category: 'Consumables & Supplies', total: 10000 }], ['opd'])).toBe(0)
    expect(coveredAmount([{ category: 'Something new', total: 10000 }], ['opd'])).toBe(0)
  })

  it('limits a cashless claim to what is unpaid, but not a reimbursement', () => {
    const partPaid = { ...invoice, balance: 40000 }
    expect(claimableAmount(invoice, agreement(), 'cashless')).toBe(110000)
    expect(claimableAmount(partPaid, agreement(), 'cashless')).toBe(40000)
    expect(claimableAmount(partPaid, agreement(), 'reimbursement')).toBe(110000)
  })

  it('needs the policy and the agreement to allow the same method', () => {
    expect(claimMethods(agreement({ methods: ['cashless'] }), policy())).toEqual(['cashless'])
    expect(claimMethods(agreement({ methods: ['cashless'] }), policy({ cashless: false }))).toEqual([])
  })
})

describe('policy and agreement checks', () => {
  it('accepts a policy through its last day and refuses it after', () => {
    expect(policyIssues(policy({ expiryDate: TODAY }), invoice.date, TODAY)).toEqual([])
    expect(policyIssues(policy({ expiryDate: '2026-12-15' }), invoice.date, TODAY)).toEqual(['This policy has expired.'])
    expect(policyIssues(policy({ startDate: '2026-12-12' }), invoice.date, TODAY)).toEqual(['The policy did not cover the invoice date.'])
    expect(policyIssues(policy({ archived: true }), invoice.date, TODAY)).toEqual(['This policy is archived.'])
  })

  it('names each reason an agreement cannot be used', () => {
    const issues = (overrides: Partial<AgreementFacts>, held = policy()) => agreementIssues(agreement(overrides), held, invoice, TODAY)
    expect(issues({})).toEqual([])
    expect(issues({ status: 'ended' })).toEqual(['The agreement is not active.'])
    // Still stored as active, but past its end date.
    expect(issues({ endDate: '2026-12-15' })).toEqual(['The agreement is not active.'])
    expect(issues({ startDate: '2026-12-20' })).toEqual(['The agreement has not started yet.'])
    expect(issues({ branchIds: ['other'] })).toEqual(['The agreement does not cover this branch.'])
    expect(issues({ coverage: ['daycare'] })).toEqual(['The agreement does not cover the services on this invoice.'])
    expect(issues({ insurerId: 'hdfc' })).toEqual(['The agreement is with a different insurer.'])
    expect(issues({ tpaId: 'medi' }, policy({ tpaId: 'vidal' }))).toEqual(['The agreement uses a different TPA.'])
    expect(issues({ tpaId: 'medi' })).toEqual([])
  })
})

describe('claim totals', () => {
  it('counts every status and treats only open cashless claims as owed to the clinic', () => {
    const { counts, amounts } = claimTotals([
      { status: 'submitted', method: 'cashless', count: 2, requested: 30000, approved: 0, settled: 0 },
      { status: 'query', method: 'cashless', count: 1, requested: 10000, approved: 0, settled: 0 },
      { status: 'approved', method: 'cashless', count: 1, requested: 20000, approved: 15000, settled: 0 },
      { status: 'approved', method: 'reimbursement', count: 1, requested: 9000, approved: 9000, settled: 0 },
      { status: 'settled', method: 'cashless', count: 1, requested: 5000, approved: 5000, settled: 4500 },
    ])
    expect(counts).toMatchObject({ total: 6, submitted: 2, query: 1, underReview: 3, approved: 2, settled: 1, rejected: 0 })
    expect(amounts).toMatchObject({ outstandingRequested: 40000, outstandingApproved: 15000, outstanding: 55000, settledAmount: 4500 })
  })
})

describe('documents and numbers', () => {
  it('knows a file by its bytes', () => {
    expect(sniffDocument(Buffer.from('%PDF-1.7'))).toBe('application/pdf')
    expect(sniffDocument(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(sniffDocument(Buffer.from('<script>'))).toBeNull()
  })

  it('never shows more than half of a masked number', () => {
    expect(maskNumber('SH12345678')).toBe('••••5678')
    expect(maskNumber('AB12')).toBe('••••12')
  })
})

describe('input', () => {
  const ID = '01930000-0000-7000-8000-000000000001'
  const body = { patientId: ID, insurerId: ID, policyNumber: 'sh-1001', holderName: 'Ananya Sharma', relationship: 'Self', startDate: '2026-01-01', expiryDate: '2026-12-31', sumInsured: 500000, policyType: 'Individual', cashless: true, reimbursement: false }

  it('checks policy dates and cover', () => {
    expect(createPolicySchema.parse(body)).toMatchObject({ policyNumber: 'SH-1001', tpaId: null, availableCover: null })
    expect(createPolicySchema.safeParse({ ...body, expiryDate: '2025-12-31' }).success).toBe(false)
    expect(createPolicySchema.safeParse({ ...body, availableCover: 500001 }).success).toBe(false)
    expect(createPolicySchema.safeParse({ ...body, sumInsured: 10.001 }).success).toBe(false)
  })

  it('asks each status for its own details', () => {
    expect(claimStatusSchema.safeParse({ to: 'query', version: 1 }).success).toBe(false)
    expect(claimStatusSchema.safeParse({ to: 'rejected', version: 1, decidedOn: TODAY }).success).toBe(false)
    expect(claimStatusSchema.safeParse({ to: 'settled', version: 1, settledAmount: 100, settledOn: TODAY }).success).toBe(false)
    expect(claimStatusSchema.safeParse({ to: 'approved', version: 1, approvedAmount: 8054.1, decidedOn: TODAY }).success).toBe(true)
    expect(claimStatusSchema.safeParse({ to: 'draft', version: 1 }).success).toBe(false)
  })
})
