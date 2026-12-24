// Labels for what the NHCX exchange reports. A step's status comes only from the insurer's answers.

export const STEP = {
  sent: ['Sent, waiting for the insurer', 'info'],
  acknowledged: ['Received by the insurer', 'info'],
  query: ['The insurer asked a question', 'warning'],
  approved: ['Approved by the insurer', 'success'],
  rejected: ['Rejected by the insurer', 'danger'],
  answered: ['Answered', 'success'],
  failed: ['Not delivered', 'danger'],
}

export const MESSAGE = {
  queued: ['Waiting to send', 'neutral'],
  sending: ['Sending', 'info'],
  accepted: ['Accepted by NHCX', 'info'],
  failed: ['Failed', 'danger'],
  unknown: ['Outcome unknown', 'warning'],
  received: ['Received', 'neutral'],
  processed: ['Processed', 'success'],
  unhandled: ['Not handled', 'warning'],
}

export const ACTION = {
  'coverageeligibility/check': 'Eligibility check',
  'coverageeligibility/on_check': 'Eligibility answer',
  'preauth/submit': 'Pre-authorisation',
  'preauth/on_submit': 'Pre-authorisation answer',
  'claim/submit': 'Claim',
  'claim/on_submit': 'Claim answer',
  'communication/request': 'Question from the insurer',
  'communication/on_request': 'Answer to the insurer',
  'paymentnotice/request': 'Payment notice',
  'paymentnotice/on_request': 'Payment acknowledgement',
  status: 'Status check',
  on_status: 'Status answer',
  error: 'Error from NHCX',
}

export const QUESTION = {
  open: ['Waiting for your answer', 'warning'],
  sent: ['Answered', 'success'],
  failed: ['Answer not delivered', 'danger'],
}

export const NOTICE = {
  settled: ['Settlement recorded', 'success'],
  recorded: ['Noted', 'neutral'],
  not_settled: ['Needs checking', 'warning'],
  unmatched: ['No matching claim', 'warning'],
}

export const PAYMENT_STAGE = { initiated: 'Payment initiated', processed: 'Payment processed', settled: 'Payment settled' }

export const labelOf = (map, key) => map[key] ?? [key ?? '—', 'neutral']

export const when = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }) : '—')
