import { api, apiUrl, currentOrgId } from '../../lib/api'
import { queryString } from '../patients/api'

const send = (path, method, body) => api(path, { method, body })
const upload = (path, kind, file) => api(`${path}${queryString({ kind })}`, { method: 'POST', body: file, headers: { 'X-File-Name': encodeURIComponent(file.name || 'document') } })
// Opened by the browser itself, so the organisation goes in the address instead of a header.
const fileUrl = (path, download) => apiUrl(`${path}${queryString({ orgId: currentOrgId(), download: download ? 1 : '' })}`)

// Patient policies and claims (backend/src/modules/insurance). Agreements are in configApi.
export const insuranceApi = {
  partners: () => api('/v1/insurance/partners'),

  policies: (patientId) => api(`/v1/insurance/policies${queryString({ patientId })}`),
  createPolicy: (body) => send('/v1/insurance/policies', 'POST', body),
  updatePolicy: (id, body) => send(`/v1/insurance/policies/${id}`, 'PATCH', body),
  verifyPolicy: (id, verified, version) => send(`/v1/insurance/policies/${id}/verification`, 'POST', { verified, version }),
  archivePolicy: (id, archived, version) => send(`/v1/insurance/policies/${id}/archive`, 'POST', { archived, version }),
  policyHistory: (id) => api(`/v1/insurance/policies/${id}/history`),
  addPolicyDocument: (id, kind, file) => upload(`/v1/insurance/policies/${id}/documents`, kind, file),
  removePolicyDocument: (id, documentId) => send(`/v1/insurance/policies/${id}/documents/${documentId}`, 'DELETE'),
  policyDocumentUrl: (documentId, download = false) => fileUrl(`/v1/insurance/policies/documents/${documentId}`, download),

  policyRegister: (query) => api(`/v1/insurance/policies/register${queryString(query)}`, { meta: true }),

  claims: (query) => api(`/v1/insurance/claims${queryString(query)}`, { meta: true }),
  claimSummary: (query) => api(`/v1/insurance/claims/summary${queryString(query)}`),
  claimReport: (query) => api(`/v1/insurance/claims/report${queryString(query)}`),
  exportClaims: (query) => api(`/v1/insurance/claims/export${queryString(query)}`),
  claimInvoices: (query) => api(`/v1/insurance/claims/invoices${queryString(query)}`),
  claimOptions: (invoiceId) => api(`/v1/insurance/claims/options${queryString({ invoiceId })}`),
  claim: (id) => api(`/v1/insurance/claims/${id}`),
  createClaim: (body) => send('/v1/insurance/claims', 'POST', body),
  updateClaim: (id, body) => send(`/v1/insurance/claims/${id}`, 'PATCH', body),
  discardClaim: (id) => send(`/v1/insurance/claims/${id}`, 'DELETE'),
  updateReferences: (id, body) => send(`/v1/insurance/claims/${id}/references`, 'PATCH', body),
  moveClaim: (id, body) => send(`/v1/insurance/claims/${id}/status`, 'POST', body),
  addClaimDocument: (id, kind, file) => upload(`/v1/insurance/claims/${id}/documents`, kind, file),
  removeClaimDocument: (id, documentId) => send(`/v1/insurance/claims/${id}/documents/${documentId}`, 'DELETE'),
  claimDocumentUrl: (documentId, download = false) => fileUrl(`/v1/insurance/claims/documents/${documentId}`, download),
}
