export const PAYMENT_STATUS = {
  paid: { label: 'Successful', tone: 'success' },
  pending: { label: 'Pending', tone: 'warning' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
}

// Razorpay's own method names.
export const METHODS = { upi: 'UPI', card: 'Card', netbanking: 'Net banking', wallet: 'Wallet', emi: 'EMI', paylater: 'Pay later' }
export const methodLabel = (method) => (method ? (METHODS[method] ?? method) : '—')

export const REFUND_FILTERS = [['', 'Any refund status'], ['none', 'Not refunded'], ['partial', 'Partially refunded'], ['full', 'Fully refunded'], ['open', 'Refund in progress'], ['review', 'Needs review']]
export const REFUND_ENTRY = {
  requested: { label: 'Requested', tone: 'warning' },
  pending: { label: 'With Razorpay', tone: 'warning' },
  processed: { label: 'Refunded', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
}
// Matches REFUND_REASONS in backend/src/modules/billing/billing.constants.ts.
export const REFUND_REASONS = ['Service cancelled', 'Duplicate payment', 'Overcharge correction', 'Payer adjustment', 'Unused advance']

// The refund side of a transaction in one label. Money on its way back counts before what has already arrived.
export function refundStatus(row) {
  if (row.refundPending > 0) return { label: 'Refund in progress', tone: 'warning' }
  if (row.refundState === 'full') return { label: 'Refunded', tone: 'info' }
  if (row.refundState === 'partial') return { label: 'Partially refunded', tone: 'info' }
  if (row.needsReview) return { label: 'Needs review', tone: 'danger' }
  return { label: row.status === 'paid' ? 'Not refunded' : '—', tone: 'neutral' }
}

const EVENTS = {
  created: 'Razorpay order created',
  paid: 'Payment verified',
  attempt_failed: 'Payment attempt failed',
  mismatch: 'Amount or order did not match',
  signature_rejected: 'Payment signature rejected',
  needs_review: 'Paid, but the visit is cancelled',
  payment_expired: 'Payment time ran out',
  order_failed: 'Razorpay order could not be created',
  cancelled: 'Cancelled before payment',
  refund_requested: 'Refund requested',
  refund_pending: 'Refund accepted by Razorpay',
  refund_processed: 'Refund completed',
  refund_failed: 'Refund failed',
}
const SOURCES = { app: 'Patient app', webhook: 'Razorpay webhook', reconcile: 'Automatic check', staff: 'Admin panel', system: 'System' }
export const eventLabel = (action) => EVENTS[action] ?? action
export const sourceLabel = (source) => SOURCES[source] ?? source

// The refund request, or the reason it cannot be sent.
export function refundRequest({ amount, reason, notes }, payment) {
  const errors = {}
  const text = amount.trim()
  const value = /^\d{1,7}(\.\d{1,2})?$/.test(text) ? Number(text) : null
  if (value === null || value < 1) errors.amount = 'Enter an amount of at least ₹1, with at most two decimals.'
  else if (value > payment.refundable) errors.amount = 'This is more than can still be refunded.'
  if (!reason) errors.reason = 'Choose a reason.'
  return { errors, body: { amount: value, reason, notes: notes.trim(), alreadyRefunded: payment.alreadyRefunded } }
}
