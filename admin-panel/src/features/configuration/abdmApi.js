import { api } from '../../lib/api'
import { queryString } from '../patients/api'

// The ABDM settings and exchange log (backend/src/modules/abdm).
export const abdmApi = {
  status: () => api('/v1/abdm'),
  check: () => api('/v1/abdm/check', { method: 'POST' }),
  saveFacility: (branchId, body) => api(`/v1/abdm/facilities/${branchId}`, { method: 'PUT', body }),
  removeFacility: (branchId) => api(`/v1/abdm/facilities/${branchId}`, { method: 'DELETE' }),
  transactions: (query) => api(`/v1/abdm/transactions${queryString(query)}`),
  retry: (id) => api(`/v1/abdm/transactions/${id}/retry`, { method: 'POST' }),
  callbacks: (query) => api(`/v1/abdm/callbacks${queryString(query)}`),
  callbackBody: (id) => api(`/v1/abdm/callbacks/${id}/body`),
}
