import { describe, expect, it } from 'vitest'
import { apiTransaction } from '../../test/fixtures/onlinePaymentsApi'
import { describeScope, pdfRows, totalsOf, workbookRows } from './exportTransactions'
import { refundRequest, refundStatus } from './transactionView'

const values = (overrides = {}) => ({ amount: '100.50', reason: 'Service cancelled', notes: ' late ', ...overrides })

describe('refund request', () => {
  it('sends the amount with what the person saw as already refunded', () => {
    const { errors, body } = refundRequest(values(), apiTransaction({ alreadyRefunded: 90, refundable: 500 }))
    expect(errors).toEqual({})
    expect(body).toEqual({ amount: 100.5, reason: 'Service cancelled', notes: 'late', alreadyRefunded: 90 })
  })

  it.each([['', /at least/], ['0.50', /at least/], ['10.005', /two decimals/], ['591', /more than/]])('refuses the amount "%s"', (amount, message) => {
    expect(refundRequest(values({ amount }), apiTransaction()).errors.amount).toMatch(message)
  })
})

describe('refund status', () => {
  it('shows money on its way back before what has arrived', () => {
    expect(refundStatus(apiTransaction({ refundState: 'partial', refundPending: 50 })).label).toBe('Refund in progress')
    expect(refundStatus(apiTransaction({ refundState: 'partial' })).label).toBe('Partially refunded')
    expect(refundStatus(apiTransaction({ needsReview: true })).label).toBe('Needs review')
  })
})

describe('exports', () => {
  const rows = [apiTransaction({ amount: 0.1 }), apiTransaction({ amount: 0.2, refundedAmount: 0.1 }), apiTransaction({ amount: 900, status: 'failed' })]

  it('counts verified payments only, to the paisa', () => {
    expect(totalsOf(rows)).toEqual({ count: 3, paid: 2, collected: 0.3, refunded: 0.1, net: 0.2 })
  })

  it('writes names as text and amounts as numbers', () => {
    const [heading, first] = workbookRows([apiTransaction({ patient: { id: 'p', fullName: '=1+1', mrn: 'PT-1' } })])
    const cell = (title) => first[heading.findIndex(({ value }) => value === title)]
    expect(cell('Patient')).toEqual({ value: '=1+1', type: String })
    expect(cell('Amount (INR)')).toMatchObject({ value: 590, type: Number })
  })

  it('never prints a script the PDF font cannot show', () => {
    expect(pdfRows([apiTransaction({ patient: { id: 'p', fullName: 'अनन्या', mrn: 'PT-1' } })])[0]).toContain('(see workbook)')
  })

  it('leaves the refund status empty for a payment that was never made', () => {
    expect(pdfRows([apiTransaction({ status: 'failed', razorpayPaymentId: null })])[0]).not.toContain('(see workbook)')
  })

  it('names the period, branch and test mode', () => {
    expect(describeScope({ from: '2026-12-01', to: '', branch: 'Main Clinic', mode: 'test' })).toBe('01 Dec 2026 to today | Main Clinic | TEST MODE: no real money')
  })
})
