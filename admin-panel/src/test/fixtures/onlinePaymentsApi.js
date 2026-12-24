import { ApiError } from '../../lib/api'

const AT = '2026-12-22T05:00:00.000Z'
const copy = (value) => JSON.parse(JSON.stringify(value))

export const apiTransaction = (overrides = {}) => ({
  id: 'op-1', reference: 'TXN-000001', live: false, status: 'paid', amount: 590, tax: 90, currency: 'INR', razorpayOrderId: 'order_Test00000001', razorpayPaymentId: 'pay_Test0000000001', method: 'upi', methodDetail: null,
  errorCode: null, errorMessage: null, expiresAt: AT, paidAt: AT, refundedAmount: 0, refundState: 'none', refundPending: 0, needsReview: false, createdAt: AT,
  patient: { id: 'pt-000184', fullName: 'Ananya Sharma', mrn: 'PT-000184' },
  branch: { id: 'b-main', name: 'Main Clinic' },
  booking: { id: 'apt-1', reference: 'APT-000001', status: 'confirmed', startsAt: '2026-12-24T05:00:00.000Z', serviceName: 'Initial assessment' },
  therapist: { id: 'dr-1', name: 'Dr. Meera Nair' },
  ledger: { id: 'pay-1', reference: 'PAY-000010', receiptNumber: 'RCT-000010' },
  payer: { fullName: 'Ananya Sharma', mobile: '9845211029', email: null },
  alreadyRefunded: 0, refundable: 590, refunds: [],
  events: [
    { id: 'e-1', action: 'created', source: 'app', note: '', by: null, at: AT },
    { id: 'e-2', action: 'paid', source: 'webhook', note: '', by: null, at: AT },
  ],
  ...overrides,
})

export const apiGateway = (overrides = {}) => ({
  status: 'connected', enabled: true, keyId: 'rzp_test_Abcdefgh1234', live: false, saved: { keySecret: true, webhookSecret: true }, webhookUrl: 'https://api.clinic.test/v1/webhooks/razorpay/token-1', webhookSeenAt: null, verifiedAt: AT, lastError: null,
  encryptionReady: true, liveAllowed: false, version: 3, ...overrides,
})

// An in-memory stand-in for the online payment routes. `calls` holds what the screens sent; `refundError` makes the next refund fail.
export function createOnlinePaymentsApi({ transactions = [apiTransaction()], gateway = apiGateway(), mode = 'test', refundError = null } = {}) {
  const state = { calls: [], transactions, gateway, refundError }
  const record = (name, ...args) => state.calls.push([name, ...copy(args)])
  const find = (id) => {
    const row = state.transactions.find((entry) => entry.id === id)
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Transaction not found.')
    return row
  }
  const matching = ({ status, query }) => state.transactions.filter((row) => (!status || row.status === status) && (!query || [row.reference, row.razorpayPaymentId, row.booking.reference, row.patient.fullName].some((text) => text?.toLowerCase().includes(query.toLowerCase()))))
  const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0)
  const money = (rows) => ({ count: rows.length, collected: sum(rows, 'amount'), refunded: sum(rows, 'refundedAmount'), net: sum(rows, 'amount') - sum(rows, 'refundedAmount') })

  return {
    state,
    api: {
      list: async (params) => {
        record('list', params)
        const rows = matching(params)
        return copy({ data: rows.slice((params.page - 1) * params.pageSize, params.page * params.pageSize), meta: { page: params.page, pageSize: params.pageSize, total: rows.length, mode } })
      },
      summary: async (params) => {
        record('summary', params)
        const of = (status) => state.transactions.filter((row) => row.status === status)
        const { count: paid, ...totals } = money(of('paid'))
        const open = state.transactions.filter((row) => row.refundPending > 0)
        return copy({
          mode, total: state.transactions.length, paid, failed: of('failed').length, pending: of('pending').length, cancelled: of('cancelled').length, ...totals, openRefunds: { count: open.length, amount: sum(open, 'refundPending') },
          needsReview: state.transactions.filter((row) => row.needsReview).length, branches: paid ? [{ id: 'b-main', name: 'Main Clinic', ...money(of('paid')) }] : [], methods: paid ? [{ method: 'upi', ...money(of('paid')) }] : [],
        })
      },
      exportRows: async (params) => (record('exportRows', params), copy(matching(params))),
      get: async (id) => copy(find(id)),
      sync: async (id) => (record('sync', id), copy(find(id))),
      refund: async (id, body) => {
        record('refund', id, body)
        if (state.refundError) throw state.refundError
        const row = find(id)
        row.refunds.push({ id: `rf-${row.refunds.length + 1}`, reference: `RFD-00000${row.refunds.length + 1}`, reason: body.reason, notes: body.notes, amount: body.amount, status: 'pending', razorpayRefundId: 'rfnd_Test00000001', error: null, requestedBy: 'Siddharth Verma', requestedAt: AT, completedAt: null })
        Object.assign(row, { refundPending: row.refundPending + body.amount, alreadyRefunded: row.alreadyRefunded + body.amount, refundable: row.refundable - body.amount })
        return copy(row)
      },
      gateway: async () => copy(state.gateway),
      saveGateway: async (body) => {
        record('saveGateway', body)
        Object.assign(state.gateway, { status: 'connected', enabled: body.enabled, keyId: body.keyId, saved: { keySecret: true, webhookSecret: state.gateway.saved.webhookSecret || Boolean(body.webhookSecret) }, version: state.gateway.version + 1 })
        return copy(state.gateway)
      },
      disconnectGateway: async (version) => {
        record('disconnectGateway', version)
        Object.assign(state.gateway, { status: 'not_connected', enabled: false, keyId: null, live: null, saved: { keySecret: false, webhookSecret: false }, version: version + 1 })
        return copy(state.gateway)
      },
    },
  }
}
