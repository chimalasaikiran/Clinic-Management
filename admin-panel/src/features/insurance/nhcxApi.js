import { api } from '../../lib/api'
import { queryString } from '../patients/api'

const send = (path, method, body) => api(path, { method, body })

// The National Health Claims Exchange (backend/src/modules/nhcx): set-up, policy and claim steps, insurers'
// questions and payment notices, and the message log.
export const nhcxApi = {
  status: () => api('/v1/nhcx'),
  makeKey: (branchId, replace = false) => send(`/v1/nhcx/branches/${branchId}/key`, 'POST', { replace }),
  setCode: (branchId, code) => send(`/v1/nhcx/branches/${branchId}/code`, 'PUT', { code }),
  check: (branchId) => send(`/v1/nhcx/branches/${branchId}/check`, 'POST'),
  setPartnerCode: (partnerId, code) => send(`/v1/nhcx/partners/${partnerId}/code`, 'PUT', { code }),

  policy: (policyId) => api(`/v1/nhcx/policies/${policyId}`),
  checkEligibility: (policyId) => send(`/v1/nhcx/policies/${policyId}/eligibility`, 'POST', {}),
  claim: (claimId) => api(`/v1/nhcx/claims/${claimId}`),
  sendPreauth: (claimId) => send(`/v1/nhcx/claims/${claimId}/preauth`, 'POST'),
  sendClaim: (claimId) => send(`/v1/nhcx/claims/${claimId}/submit`, 'POST'),

  questions: (query) => api(`/v1/nhcx/questions${queryString(query)}`),
  reply: (id, body) => send(`/v1/nhcx/questions/${id}/reply`, 'POST', body),
  paymentNotices: (query) => api(`/v1/nhcx/payment-notices${queryString(query)}`),

  messages: (query) => api(`/v1/nhcx/messages${queryString(query)}`),
  retry: (id) => send(`/v1/nhcx/messages/${id}/retry`, 'POST'),
  statusCheck: (id) => send(`/v1/nhcx/messages/${id}/status-check`, 'POST'),
}
