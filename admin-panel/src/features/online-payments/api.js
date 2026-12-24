import { api } from '../../lib/api'
import { queryString } from '../patients/api'

const post = (path, body) => api(path, { method: 'POST', body })

export const onlinePaymentsApi = {
  list: (params) => api(`/v1/online-payments${queryString(params)}`, { meta: true }),
  summary: (params) => api(`/v1/online-payments/summary${queryString(params)}`),
  exportRows: (params) => api(`/v1/online-payments/export${queryString(params)}`),
  get: (id) => api(`/v1/online-payments/${id}`),
  sync: (id) => post(`/v1/online-payments/${id}/sync`),
  refund: (id, body) => post(`/v1/online-payments/${id}/refunds`, body),
  gateway: () => api('/v1/payment-gateway'),
  saveGateway: (body) => api('/v1/payment-gateway', { method: 'PUT', body }),
  disconnectGateway: (version) => api(`/v1/payment-gateway${queryString({ version })}`, { method: 'DELETE' }),
}
