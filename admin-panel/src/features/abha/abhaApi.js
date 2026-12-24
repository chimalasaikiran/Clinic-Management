import { api, apiUrl, currentOrgId } from '../../lib/api'
import { queryString } from '../patients/api'

const post = (path, body) => api(path, { method: 'POST', body })

// ABHA at the desk (backend/src/modules/abha): one journey per creation or verification, then link or register.
export const abhaApi = {
  consent: () => api('/v1/abha/consent'),
  start: (body) => post('/v1/abha/flows', body),
  flow: (id) => api(`/v1/abha/flows/${id}`),
  requestOtp: (id, body) => post(`/v1/abha/flows/${id}/otp`, body),
  resend: (id) => post(`/v1/abha/flows/${id}/resend`),
  verify: (id, body) => post(`/v1/abha/flows/${id}/verify`, body),
  chooseAccount: (id, abhaNumber) => post(`/v1/abha/flows/${id}/account`, { abhaNumber }),
  suggestions: (id) => api(`/v1/abha/flows/${id}/address-suggestions`),
  setAddress: (id, abhaAddress) => post(`/v1/abha/flows/${id}/address`, { abhaAddress }),
  createFromLogin: (id, consent) => post(`/v1/abha/flows/${id}/create`, consent),
  updateMobile: (id, mobile) => post(`/v1/abha/flows/${id}/mobile-update/otp`, { mobile }),
  link: (id, patientId) => post(`/v1/abha/flows/${id}/link`, { patientId }),
  register: (id, body) => post(`/v1/abha/flows/${id}/register`, body),
  forPatient: (patientId) => api(`/v1/abha/patients/${patientId}`),
  unlink: (patientId, reason) => post(`/v1/abha/patients/${patientId}/unlink`, { reason }),
  // Record sharing as HIP (backend/src/modules/abdm): visits linked to the ABHA, consents received, records disclosed.
  sharingLinks: (patientId) => api(`/v1/abdm/patients/${patientId}/links`),
  retryLinks: (patientId) => post(`/v1/abdm/patients/${patientId}/links/retry`),
  sharing: (patientId) => api(`/v1/abdm/patients/${patientId}/sharing`),
  // Records requested from other facilities as HIU: requests, what each facility granted, and the records received.
  otherRecords: (patientId) => api(`/v1/abdm/patients/${patientId}/records`),
  requestRecords: (patientId, body) => post(`/v1/abdm/patients/${patientId}/record-requests`, body),
  checkRequest: (id) => post(`/v1/abdm/record-requests/${id}/status-check`),
  refetchRecords: (artefactId) => post(`/v1/abdm/consent-artefacts/${artefactId}/refetch`),
  openRecord: (id) => api(`/v1/abdm/received-records/${id}`),
  // The card is a file, opened in a new tab: the organisation goes in the address because a link carries no header.
  cardUrl: (id) => apiUrl(`/v1/abha/flows/${id}/card${queryString({ orgId: currentOrgId() })}`),
}

// Scan & Share: counters (an organisation setting) and the desk's queue of shared profiles.
export const scanShareApi = {
  counters: () => api('/v1/abdm/counters'),
  addCounter: (body) => post('/v1/abdm/counters', body),
  updateCounter: (id, body) => api(`/v1/abdm/counters/${id}`, { method: 'PATCH', body }),
  list: (query) => api(`/v1/abdm/shares${queryString(query)}`),
  detail: (id) => api(`/v1/abdm/shares/${id}`),
  assign: (id, patientId) => post(`/v1/abdm/shares/${id}/assign`, { patientId }),
  register: (id, body) => post(`/v1/abdm/shares/${id}/register`, body),
  close: (id) => post(`/v1/abdm/shares/${id}/close`),
}
