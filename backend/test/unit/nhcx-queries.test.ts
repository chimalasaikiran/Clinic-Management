import { describe, expect, it } from 'vitest'
import { MAX_ATTACHMENT_BYTES } from '../../src/modules/nhcx/claim-bundles'
import { claimNumbers, communicationReply, paymentAcknowledgement, readPayment, readQuestion } from '../../src/modules/nhcx/query-bundles'

// Sandbox-style test values only, shaped after the NHCX communication and payment notice examples.
const question = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    { fullUrl: 'urn:uuid:task-1', resource: { resourceType: 'Task', status: 'requested', input: [{ type: { text: 'claimNumber' }, valueString: 'INS-CLM-9' }] } },
    {
      fullUrl: 'urn:uuid:ask-1',
      resource: {
        resourceType: 'CommunicationRequest',
        status: 'active',
        about: [{ reference: 'urn:uuid:claim-1', identifier: { value: 'CLM-000001' } }],
        payload: [{ contentString: 'Please send the discharge summary.' }, { contentString: 'Also the final bill.' }],
      },
    },
  ],
}

const notice = (extra: Record<string, unknown> = {}) => ({
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    { fullUrl: 'urn:uuid:notice-1', resource: { resourceType: 'PaymentNotice', amount: { value: 1500, currency: 'INR' }, request: { identifier: { value: 'INS-CLM-9' } } } },
    {
      fullUrl: 'urn:uuid:recon-1',
      resource: {
        resourceType: 'PaymentReconciliation',
        paymentDate: '2026-12-18',
        paymentAmount: { value: 1500, currency: 'INR' },
        paymentIdentifier: { value: 'UTR0000123' },
        detail: [
          { type: { text: 'payment' }, amount: { value: 1500 } },
          { type: { text: 'Co-payment' }, amount: { value: 300 } },
        ],
        ...extra,
      },
    },
  ],
})

describe('NHCX questions and payment notices', () => {
  it('finds the claim numbers an insurer names, from references and task inputs', () => {
    expect(claimNumbers(question).sort()).toEqual(['CLM-000001', 'INS-CLM-9'])
    expect(claimNumbers(notice())).toEqual(['INS-CLM-9'])
    expect(claimNumbers({ resourceType: 'Bundle', entry: [] })).toEqual([])
    expect(claimNumbers(null)).toEqual([])
  })

  it('reads the question text, falling back to the reason', () => {
    expect(readQuestion(question)).toBe('Please send the discharge summary.\nAlso the final bill.')
    expect(readQuestion({ resourceType: 'CommunicationRequest', reasonCode: [{ text: 'Missing papers' }] })).toBe('Missing papers')
    expect(readQuestion({ resourceType: 'Bundle', entry: [] })).toBeNull()
  })

  it('reads the payment: amount, date, UTR, and deductions without the payment line', () => {
    expect(readPayment(notice())).toEqual({ noticeAmount: 1500, paymentAmount: 1500, paymentDate: '2026-12-18', utr: 'UTR0000123', deductions: [{ type: 'Co-payment', amount: 300 }] })
    expect(readPayment(notice({ paymentDate: 'yesterday', paymentAmount: { value: -5 } }))).toMatchObject({ paymentDate: null, paymentAmount: 1500 })
    expect(readPayment(question)).toBeNull()
  })

  it('answers a question with the text, the documents, and the insurer’s resources as received', () => {
    const reply = communicationReply(question, 'Attached.', [{ kind: 'discharge', fileName: 'summary.pdf', mimeType: 'application/pdf', data: Buffer.from('%PDF-1.4 test') }])
    expect(reply).toMatchObject({ resourceType: 'Bundle', type: 'collection' })
    const types = reply.entry.map((entry) => entry.resource.resourceType)
    expect(types).toEqual(['Task', 'Communication', 'CommunicationRequest'])
    const communication = reply.entry[1]!.resource as Record<string, any>
    expect(communication.basedOn).toEqual([{ reference: 'urn:uuid:ask-1' }])
    expect(communication.payload[0]).toEqual({ contentString: 'Attached.' })
    expect(Buffer.from(communication.payload[1].contentAttachment.data, 'base64').toString()).toBe('%PDF-1.4 test')
    // The insurer's references are kept as they sent them.
    expect(reply.entry[2]!.fullUrl).toBe('urn:uuid:ask-1')
    const task = reply.entry[0]!.resource as Record<string, any>
    expect(task.input[0].valueReference.reference).toBe(reply.entry[1]!.fullUrl)
  })

  it('refuses documents over 10 MB in all', () => {
    const big = { kind: 'scan', fileName: 'scan.pdf', mimeType: 'application/pdf', data: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1) }
    expect(() => communicationReply(question, 'Attached.', [big])).toThrow(expect.objectContaining({ code: 'DOCUMENTS_TOO_LARGE' }))
  })

  it('acknowledges a payment notice with its claim number, pointing at the notice', () => {
    const ack = paymentAcknowledgement(notice(), 'INS-CLM-9')
    expect(ack.entry).toHaveLength(1)
    const task = ack.entry[0]!.resource as Record<string, any>
    expect(task.focus).toEqual({ reference: 'urn:uuid:notice-1' })
    expect(task.output).toEqual([{ type: { text: 'paymentack' }, valueBoolean: true }, { type: { text: 'claimNumber' }, valueString: 'INS-CLM-9' }])
  })
})
