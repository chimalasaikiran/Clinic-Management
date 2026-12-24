import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { pathFor, ROUTES } from '../../../config/routes'
import { ApiError } from '../../../lib/api'
import { authState } from '../../../test/auth'
import { billingFake } from '../../../test/fixtures/billingFake'
import { apiGateway, apiTransaction, createOnlinePaymentsApi } from '../../../test/fixtures/onlinePaymentsApi'
import { createWorkspaceApi } from '../../../test/fixtures/workspaceApi'
import { renderRoute } from '../../../test/renderRoute'
import { exportExcel, exportPdf } from '../exportTransactions'

vi.mock('../exportTransactions', () => ({ exportExcel: vi.fn(async () => {}), exportPdf: vi.fn(async () => {}) }))

const setup = () => userEvent.setup({ delay: null })
const calls = (name) => billingFake.onlinePayments.state.calls.filter(([call]) => call === name).map(([, ...args]) => args)
const withRole = (...permissions) => ({ auth: authState({ permissions, roles: [{ id: 'r', name: 'Staff' }] }) })
const detail = pathFor(ROUTES.onlineTransaction, { transactionId: 'op-1' })
const tile = (label) => screen.getAllByText(label).find((node) => node.tagName === 'DT').nextSibling
const failed = apiTransaction({ id: 'op-2', reference: 'TXN-000002', status: 'failed', amount: 700, razorpayPaymentId: null, method: null, paidAt: null, ledger: null, refundable: 0, booking: { id: 'apt-2', reference: 'APT-000002', status: 'cancelled', startsAt: '2026-12-24T06:00:00.000Z', serviceName: null } })

describe('transactions list', () => {
  it('shows totals from verified payments and every field of a transaction', async () => {
    billingFake.useOnlinePayments(createOnlinePaymentsApi({ transactions: [apiTransaction(), failed] }))
    renderRoute(ROUTES.onlineTransactions)
    const row = (await screen.findByRole('link', { name: 'TXN-000001' })).closest('tr')
    for (const text of ['pay_Test0000000001', 'order_Test00000001', 'Ananya Sharma', 'PT-000184', 'APT-000001', 'Main Clinic', 'Dr. Meera Nair', '₹590.00', 'UPI', 'Successful', 'Not refunded']) expect(row).toHaveTextContent(text)
    await waitFor(() => expect(tile('Amount collected')).toHaveTextContent('₹590.00'))
    expect(tile('Transactions')).toHaveTextContent('2')
    expect(tile('Failed')).toHaveTextContent('1')
    expect(screen.getByText('Showing test payments')).toBeInTheDocument()
    expect(within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('link', { name: 'Online Transactions' })).toHaveAttribute('aria-current', 'page')
  })

  it('sends the search, filters and sort to the API and starts again at page 1', async () => {
    billingFake.useOnlinePayments(createOnlinePaymentsApi({ transactions: Array.from({ length: 30 }, (_, index) => apiTransaction({ id: `op-${index}`, reference: `TXN-${index}` })) }))
    const user = setup()
    renderRoute(ROUTES.onlineTransactions)
    await user.click(await screen.findByRole('button', { name: 'Next' }))
    await waitFor(() => expect(calls('list').at(-1)[0].page).toBe(2))
    await user.selectOptions(screen.getByLabelText('Payment method'), 'upi')
    await user.selectOptions(screen.getByLabelText('Payment status'), 'paid')
    await user.selectOptions(screen.getByLabelText('Refund status'), 'none')
    await user.selectOptions(screen.getByLabelText('Sort by'), 'amount:desc')
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-01' } })
    fireEvent.change(screen.getByLabelText('Search transactions'), { target: { value: 'TXN' } })
    await waitFor(() => expect(calls('list').at(-1)[0]).toMatchObject({ page: 1, method: 'upi', status: 'paid', refund: 'none', sort: 'amount', order: 'desc', from: '2026-12-01', query: 'TXN' }))
  })

  it('exports the filtered rows to Excel and PDF', async () => {
    const user = setup()
    renderRoute(`${ROUTES.onlineTransactions}?status=paid&from=2026-12-01`)
    await screen.findByRole('link', { name: 'TXN-000001' })
    await user.click(screen.getByRole('button', { name: 'Export Excel' }))
    await waitFor(() => expect(exportExcel).toHaveBeenCalledWith([expect.objectContaining({ reference: 'TXN-000001' })]))
    await user.click(await screen.findByRole('button', { name: 'Export PDF' }))
    await waitFor(() => expect(exportPdf).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ from: '2026-12-01', mode: 'test' })))
    expect(calls('exportRows')[0][0]).toMatchObject({ status: 'paid', from: '2026-12-01' })
  })

  it('shows a new payment without a page refresh', async () => {
    const source = new EventTarget()
    source.close = () => {}
    billingFake.useWorkspace(createWorkspaceApi({ stream: () => source }))
    renderRoute(ROUTES.onlineTransactions)
    await screen.findByRole('link', { name: 'TXN-000001' })
    billingFake.onlinePayments.state.transactions.unshift(apiTransaction({ id: 'op-9', reference: 'TXN-000009' }))
    act(() => source.dispatchEvent(new Event('payments')))
    expect(await screen.findByRole('link', { name: 'TXN-000009' })).toBeInTheDocument()
    await waitFor(() => expect(tile('Amount collected')).toHaveTextContent('₹1,180.00'))
  })

  it('is closed to people who may not see payments', async () => {
    renderRoute(ROUTES.onlineTransactions, undefined, withRole('patients.view'))
    expect(await screen.findByText('You do not have access to this page')).toBeInTheDocument()
  })
})

describe('transaction', () => {
  it('links the patient, booking and receipt and shows the history', async () => {
    renderRoute(detail)
    expect(await screen.findByRole('link', { name: 'Ananya Sharma' })).toHaveAttribute('href', '/patients/pt-000184')
    expect(screen.getByRole('link', { name: 'APT-000001' })).toHaveAttribute('href', '/patients/pt-000184/appointment/apt-1')
    expect(screen.getByRole('link', { name: 'RCT-000010' })).toBeInTheDocument()
    expect(screen.getByText('Payment verified')).toBeInTheDocument()
  })

  it('refunds part of a payment after a second confirmation', async () => {
    const user = setup()
    renderRoute(detail)
    await user.click(await screen.findByRole('button', { name: 'Refund' }))
    const dialog = screen.getByRole('dialog')
    await user.clear(within(dialog).getByLabelText(/Refund amount/))
    await user.type(within(dialog).getByLabelText(/Refund amount/), '200')
    await user.selectOptions(within(dialog).getByLabelText(/Reason/), 'Service cancelled')
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }))
    expect(calls('refund')).toHaveLength(0)
    await user.click(within(dialog).getByRole('button', { name: 'Refund ₹200.00' }))
    expect(await screen.findByText('RFD-000001')).toBeInTheDocument()
    expect(calls('refund')).toEqual([['op-1', { amount: 200, reason: 'Service cancelled', notes: '', alreadyRefunded: 0 }]])
    expect(screen.getAllByText('₹390.00').length).toBeGreaterThan(0)
  })

  it('closes the dialog when someone else refunded first', async () => {
    billingFake.useOnlinePayments(createOnlinePaymentsApi({ refundError: new ApiError(409, 'REFUNDS_CHANGED', 'Another refund was made meanwhile.') }))
    const user = setup()
    renderRoute(detail)
    await user.click(await screen.findByRole('button', { name: 'Refund' }))
    await user.selectOptions(screen.getByLabelText(/Reason/), 'Duplicate payment')
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await user.click(screen.getByRole('button', { name: 'Refund ₹590.00' }))
    expect(await screen.findByText('Another refund was made meanwhile.')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('offers no refund without the settlement permission', async () => {
    renderRoute(detail, undefined, withRole('accounting.payments'))
    expect(await screen.findByRole('button', { name: 'Check with Razorpay' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Refund' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Ananya Sharma' })).not.toBeInTheDocument()
  })
})

describe('payment gateway', () => {
  it('saves new keys and never shows a saved secret', async () => {
    billingFake.useOnlinePayments(createOnlinePaymentsApi({ gateway: apiGateway({ status: 'not_connected', enabled: false, keyId: null, live: null, saved: { keySecret: false, webhookSecret: false }, webhookUrl: null, version: 0 }) }))
    const user = setup()
    renderRoute(ROUTES.paymentGateway)
    await user.type(await screen.findByLabelText(/Key ID/), 'rzp_test_Abcdefgh1234')
    await user.type(screen.getByLabelText(/Key secret/), 'example-key-secret')
    await user.type(screen.getByLabelText(/Webhook secret/), 'example-webhook-secret')
    await user.click(screen.getByRole('switch', { name: 'Offer online payment in the app' }))
    await user.click(screen.getByRole('button', { name: 'Save and check' }))
    expect(await screen.findByText('Connected')).toBeInTheDocument()
    expect(calls('saveGateway')).toEqual([[{ keyId: 'rzp_test_Abcdefgh1234', keySecret: 'example-key-secret', webhookSecret: 'example-webhook-secret', enabled: true, version: 0 }]])
    expect(screen.getByLabelText(/Key secret/)).toHaveValue('')
  })

  it('asks before disconnecting', async () => {
    const user = setup()
    renderRoute(ROUTES.paymentGateway)
    await user.click(await screen.findByRole('button', { name: 'Disconnect' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Disconnect' }))
    expect(await screen.findByText('Not connected')).toBeInTheDocument()
    expect(calls('disconnectGateway')).toEqual([[3]])
  })

  it('needs organisation settings', async () => {
    renderRoute(ROUTES.paymentGateway, undefined, withRole('accounting.payments'))
    expect(await screen.findByText('You do not have access to this page')).toBeInTheDocument()
  })
})
