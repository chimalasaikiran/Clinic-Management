import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pathFor, ROUTES } from '../../config/routes'
import { ApiError } from '../../lib/api'
import { authState } from '../../test/auth'
import { billingFake } from '../../test/fixtures/billingFake'
import { apiClaim, createInsuranceApi } from '../../test/fixtures/insuranceApi'
import { renderRoute } from '../../test/renderRoute'

// A stand-in for the backend's NHCX routes. Sandbox-style participant codes only.
const fake = vi.hoisted(() => ({ api: null }))
vi.mock('./nhcxApi', () => ({ nhcxApi: new Proxy({}, { get: (_, method) => (...args) => fake.api[method](...args) }) }))
// The ABDM half of the page, kept minimal: only the NHCX part is under test here.
vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async (text) => `data:image/png;base64,${btoa(text)}`) } }))
vi.mock('../configuration/abdmApi', () => {
  const status = {
    platform: { configured: false, environment: 'sandbox', gatewayUrl: 'https://dev.abdm.gov.in', bridgeUrl: null, encryptionReady: true, workerEnabled: true, retentionDays: 7, productionApproved: false },
    milestones: [],
    counts: { queued: 0, awaitingCallback: 0, completed: 0, failed: 0, unknown: 0, timedOut: 0, callbacksUnhandled: 0, callbacksFailed: 0 },
    branches: [{ id: 'b-main', code: 'MAIN', name: 'Main Clinic', city: 'Hyderabad', status: 'active', facility: null }],
  }
  const empty = async () => ({ items: [], page: 1, pageSize: 25, total: 0 })
  return { abdmApi: { status: async () => JSON.parse(JSON.stringify(status)), transactions: empty, callbacks: empty } }
})

const STAMP = '2026-12-20T05:00:00.000Z'
const PAYER = '1000003538@hcx'
const setup = () => userEvent.setup({ delay: null })
const withRole = (...permissions) => ({ auth: authState({ permissions, roles: [{ id: 'r', name: 'Staff' }] }) })
const detail = pathFor(ROUTES.insuranceClaim, { claimId: 'clm-1' })
const DOCUMENT = { id: 'doc-1', kind: 'invoice', fileName: 'invoice.pdf', mimeType: 'application/pdf', size: 2048, createdAt: STAMP, createdBy: 'Siddharth Verma' }

function createNhcxApi({ claim = {}, status } = {}) {
  const state = {
    calls: [],
    claim: { id: 'clm-1', reference: 'CLM-000001', status: 'draft', method: 'cashless', nhcxPreauth: null, nhcxPreauthAmount: null, nhcxPreauthRef: null, nhcxPreauthNote: null, nhcxClaim: null, nhcxClaimNote: null, recipientCode: PAYER, messages: [], questions: [], paymentNotices: [], ...claim },
    status: status ?? {
      configured: false,
      environment: 'sandbox',
      endpointUrl: 'https://api.clinic.test/nhcx',
      branches: [{ id: 'b-main', name: 'Main Clinic', code: 'MAIN', facilityId: 'IN2810014366', participant: null }],
      partners: [{ id: 'p-star', name: 'Star Health', type: 'insurer', active: true, nhcxCode: null }],
    },
    messages: [
      { id: 'm-1', direction: 'outgoing', action: 'claim/submit', senderCode: '1000004446@hcx', recipientCode: PAYER, apiCallId: 'a-1', status: 'failed', claimId: 'clm-1', policyId: null, attempts: 1, httpStatus: 400, errorCode: 'NHCX-1005', errorMessage: 'Header missing', createdAt: STAMP },
      { id: 'm-2', direction: 'outgoing', action: 'communication/on_request', senderCode: '1000004446@hcx', recipientCode: PAYER, apiCallId: 'a-2', status: 'failed', claimId: null, policyId: null, attempts: 1, httpStatus: 400, errorCode: 'NHCX-1005', errorMessage: 'Header missing', createdAt: STAMP },
    ],
  }
  const record = (name, ...args) => state.calls.push([name, ...args])
  const copy = (value) => JSON.parse(JSON.stringify(value))
  const participant = (overrides) => ({ id: 'np-1', branchId: 'b-main', facilityId: 'IN2810014366', participantCode: null, encryptionCert: btoa('-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n'), certificateExpiresAt: '2027-12-20T05:00:00.000Z', registryStatus: null, registryEndpoint: null, registryCertMatches: null, lastCheckedAt: null, lastError: null, ...overrides })
  return {
    state,
    claim: async () => copy(state.claim),
    sendPreauth: async (id) => (record('sendPreauth', id), Object.assign(state.claim, { nhcxPreauth: 'sent' }), copy(state.claim)),
    sendClaim: async (id) => (record('sendClaim', id), Object.assign(state.claim, { nhcxClaim: 'sent' }), copy(state.claim)),
    reply: async (id, body) => {
      record('reply', id, body)
      const question = state.claim.questions.find((entry) => entry.id === id)
      Object.assign(question, { status: 'sent', reply: body.reply, replyDocumentIds: body.documentIds, repliedAt: STAMP })
      return copy(question)
    },
    status: async () => copy(state.status),
    makeKey: async (branchId, replace) => {
      record('makeKey', branchId, replace)
      state.status.branches[0].participant = participant()
      return copy(state.status.branches[0].participant)
    },
    setCode: async (branchId, code) => {
      record('setCode', branchId, code)
      if (!/@hcx$/.test(code ?? '@hcx')) throw new ApiError(422, 'INVALID_PARTICIPANT_CODE', 'Enter the participant code as NHCX issued it, for example 1000004446@hcx.')
      state.status.branches[0].participant.participantCode = code
      return copy(state.status.branches[0].participant)
    },
    check: async (branchId) => {
      record('check', branchId)
      Object.assign(state.status.branches[0].participant, { registryStatus: 'Active', registryEndpoint: 'https://api.clinic.test/nhcx', registryCertMatches: true, lastCheckedAt: STAMP })
      return copy(state.status.branches[0].participant)
    },
    setPartnerCode: async (partnerId, code) => {
      record('setPartnerCode', partnerId, code)
      state.status.partners[0].nhcxCode = code
      return copy(state.status.partners[0])
    },
    messages: async () => copy(state.messages),
    retry: async (id) => (record('retry', id), { id }),
    statusCheck: async (id) => (record('statusCheck', id), { id }),
    policy: async () => ({ id: 'pol-1', nhcxEligibility: null, nhcxInforce: null, nhcxBalance: null, nhcxEligibilityNote: null, nhcxCheckedAt: null, recipientCode: PAYER }),
  }
}

const calls = (name) => fake.api.state.calls.filter(([call]) => call === name).map(([, ...args]) => args)

beforeEach(() => {
  fake.api = createNhcxApi()
})

describe('a claim on NHCX', () => {
  const open = (claim = {}, nhcx = {}, options) => {
    billingFake.useInsurance(createInsuranceApi({ claims: [apiClaim({ documents: [DOCUMENT], ...claim })] }))
    fake.api = createNhcxApi({ claim: nhcx })
    return renderRoute(detail, undefined, options)
  }

  it('sends a cashless draft and then keeps it from being edited or moved by hand', async () => {
    const user = setup()
    open()
    await user.click(await screen.findByRole('button', { name: 'Send the claim through NHCX' }))
    await waitFor(() => expect(calls('sendClaim')).toEqual([['clm-1']]))
    expect(await screen.findByText('Sent, waiting for the insurer')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send the claim through NHCX' })).not.toBeInTheDocument()
  })

  it('hides editing and discarding while the insurer has the claim', async () => {
    open({ nhcxClaim: 'acknowledged' }, { nhcxClaim: 'acknowledged' })
    expect(await screen.findByText('Received by the insurer')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Edit draft' })).not.toBeInTheDocument()
  })

  it('answers the insurer’s question with a document of the claim', async () => {
    const user = setup()
    open({ status: 'query', queryDetails: 'Please send the final bill.' }, {
      status: 'query',
      nhcxClaim: 'query',
      questions: [{ id: 'q-1', claimId: 'clm-1', senderCode: PAYER, question: 'Please send the final bill.', status: 'open', reply: null, replyDocumentIds: [], repliedAt: null, errorMessage: null, createdAt: STAMP }],
    })
    await user.click(await screen.findByRole('button', { name: 'Answer' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Send answer' }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Write the answer to the insurer.')
    await user.type(within(dialog).getByLabelText(/Answer/), 'The final bill is attached.')
    await user.click(within(dialog).getByLabelText('invoice.pdf'))
    await user.click(within(dialog).getByRole('button', { name: 'Send answer' }))
    await waitFor(() => expect(calls('reply')).toEqual([['q-1', { reply: 'The final bill is attached.', documentIds: ['doc-1'] }]]))
    expect(await screen.findByText(/The final bill is attached\. · 1 document/)).toBeInTheDocument()
  })

  it('shows a payment notice and reminds that it adds no payment', async () => {
    open({ status: 'settled', approvedAmount: 9000, settledAmount: 8500, settledOn: '2026-12-20', settlementReference: 'UTR0000123' }, {
      status: 'settled',
      nhcxClaim: 'approved',
      paymentNotices: [{ id: 'n-1', claimId: 'clm-1', stage: 'settled', paymentAmount: 8500, noticeAmount: 8500, paymentDate: '2026-12-20', utr: 'UTR0000123', deductions: [{ type: 'Co-payment', amount: 500 }], outcome: 'settled', note: null, createdAt: STAMP }],
    })
    expect(await screen.findByText('Settlement recorded')).toBeInTheDocument()
    expect(screen.getByText(/Deductions: Co-payment/)).toBeInTheDocument()
    expect(screen.getByText(/A payment notice never adds a payment to the invoice/)).toBeInTheDocument()
  })

  it('stays out of the way when neither the insurer nor the TPA is on NHCX', async () => {
    open({}, { recipientCode: null })
    expect(await screen.findByRole('button', { name: 'Discard' })).toBeInTheDocument()
    expect(screen.queryByText('Not sent through NHCX')).not.toBeInTheDocument()
  })

  it('lets staff without claim processing see but not send', async () => {
    open({}, {}, withRole('patients.view', 'insurance.view', 'insurance.claims'))
    expect(await screen.findByText('Not sent through NHCX')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send the claim through NHCX' })).not.toBeInTheDocument()
  })
})

describe('NHCX set-up on the ABDM page', () => {
  it('makes a branch key, takes the participant code and checks the registry', async () => {
    const user = setup()
    renderRoute(ROUTES.abdm)
    await user.click(await screen.findByRole('button', { name: 'Make key' }))
    await waitFor(() => expect(calls('makeKey')).toEqual([['b-main', undefined]]))

    await user.click(await screen.findByRole('button', { name: 'Enter code' }))
    let dialog = screen.getByRole('dialog')
    await user.type(within(dialog).getByLabelText('NHCX participant code'), 'not-a-code')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Enter the participant code as NHCX issued it')
    await user.clear(within(dialog).getByLabelText('NHCX participant code'))
    await user.type(within(dialog).getByLabelText('NHCX participant code'), '1000004446@hcx')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await user.click(await screen.findByRole('button', { name: 'Check' }))
    expect(await screen.findByText('Active, certificate matches')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Add code' }))
    dialog = screen.getByRole('dialog')
    await user.type(within(dialog).getByLabelText('NHCX participant code'), PAYER)
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(calls('setPartnerCode')).toEqual([['p-star', PAYER]]))
  })

  it('sends again only messages not tied to a claim or policy', async () => {
    renderRoute(ROUTES.abdm)
    expect(await screen.findByText('Sent: Answer to the insurer')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Send again' })).toHaveLength(1)
  })
})
