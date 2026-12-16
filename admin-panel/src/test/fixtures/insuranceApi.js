import { ApiError } from '../../lib/api'
import { SAVED_PARTNERS } from './configApi'

// An in-memory stand-in for the policy and claim endpoints (backend/src/modules/insurance), for page tests. It
// returns the same shapes and records what the screens send. The real rules are tested against the database in
// backend/test/integration/insurance-claims.test.ts.

const clone = (value) => JSON.parse(JSON.stringify(value))
const STAMP = '2026-11-01T09:00:00.000Z'
const BY = 'Siddharth Verma'
const STAR = { id: 'p-star', name: 'Star Health' }
const MEDI = { id: 'p-mdi', name: 'Medi Assist' }
const NEXT = { draft: ['submitted'], submitted: ['query', 'approved', 'rejected'], query: ['submitted', 'approved', 'rejected'], approved: ['settled'], rejected: [], settled: [] }

export const apiPolicy = (overrides = {}) => ({
  id: 'pol-1', patientId: 'pt-000184', policyNumber: 'SH-2026-1001', memberId: 'MEM-1', holderName: 'Ananya Sharma', relationship: 'Self', startDate: '2026-01-01', expiryDate: '2099-12-31', sumInsured: 500000, availableCover: 450000,
  policyType: 'Individual', cashless: true, reimbursement: true, verification: 'pending', verifiedAt: null, verifiedBy: null, archivedAt: null, expired: false, version: 1, createdAt: STAMP, updatedAt: STAMP, createdBy: BY,
  insurer: STAR, tpa: MEDI, documents: [],
  ...overrides,
})

export const apiClaim = (overrides = {}) => ({
  id: 'clm-1', reference: 'CLM-000001', status: 'draft', method: 'cashless', treatment: 'Consultation', invoiceAmount: 10000, requestedAmount: 8000, approvedAmount: null, patientResponsibility: null, settledAmount: null,
  submittedOn: null, decidedOn: null, settledOn: null, createdAt: STAMP, version: 1,
  patient: { id: 'pt-000184', mrn: 'PT-000184', fullName: 'Ananya Sharma', mobile: '9845211029' }, insurer: STAR, tpa: MEDI, branch: { id: 'b-main', name: 'Main Clinic' }, invoice: { id: 'inv-1', reference: 'INV-000001', date: '2026-10-12' },
  policyId: 'pol-1', agreementId: 'a-1', practitionerId: null, policyNumber: 'SH-2026-1001', insurerReference: null, tpaReference: null, settlementReference: null, rejectionReason: null, queryDetails: null, staffNotes: '', updatedAt: STAMP,
  policy: { id: 'pol-1', holderName: 'Ananya Sharma', relationship: 'Self', startDate: '2026-01-01', expiryDate: '2099-12-31', sumInsured: 500000, policyType: 'Individual', verification: 'verified', documents: [] },
  agreement: { id: 'a-1', code: 'AGR-0001', reference: 'STAR-HYD-01', startDate: '2026-01-01', endDate: '2099-12-31', status: 'active' },
  practitioner: null, createdBy: BY, updatedBy: null, documents: [], history: [{ id: 'h-1', fromStatus: null, toStatus: 'draft', remarks: 'Claim created', changedAt: STAMP, changedBy: BY }],
  ...overrides,
})

export const apiOptions = (overrides = {}) => ({
  invoice: {
    id: 'inv-1', reference: 'INV-000001', date: '2026-10-12', title: 'Consultation', payer: 'Insurance / TPA', total: 10000, balance: 10000, patient: { id: 'pt-000184', mrn: 'PT-000184', fullName: 'Ananya Sharma' }, branch: { id: 'b-main', name: 'Main Clinic' }, encounter: null,
    lines: [{ name: 'Physiotherapy consultation', category: 'Consultation', total: 8000 }, { name: 'X-ray', category: 'Diagnostic & Lab', total: 2000 }],
  },
  openClaim: null,
  practitioners: [{ id: 'dr-1', displayName: 'Dr. Rahul Mehta' }],
  practitionerId: 'dr-1',
  policies: [
    {
      id: 'pol-1', insurer: STAR, tpa: MEDI, policyNumber: 'SH-2026-1001', expiryDate: '2099-12-31', verification: 'verified', issues: [],
      agreements: [
        { id: 'a-1', code: 'AGR-0001', reference: 'STAR-HYD-01', tpa: MEDI, endDate: '2099-12-31', issues: [], methods: [{ method: 'cashless', claimable: 8000 }, { method: 'reimbursement', claimable: 8000 }] },
        { id: 'a-0', code: 'AGR-0000', reference: 'STAR-HYD-00', tpa: MEDI, endDate: '2025-12-31', issues: ['The agreement is not active.'], methods: [{ method: 'cashless', claimable: 8000 }] },
      ],
    },
    { id: 'pol-0', insurer: STAR, tpa: null, policyNumber: 'SH-OLD', expiryDate: '2025-12-31', verification: 'pending', issues: ['This policy has expired.'], agreements: [] },
  ],
  ...overrides,
})

const fail = (status, code, message) => new ApiError(status, code, message)

export function createInsuranceApi({ partners = SAVED_PARTNERS, policies = [], claims = [], options = apiOptions() } = {}) {
  const state = { partners: clone(partners), policies: clone(policies), claims: clone(claims), options: clone(options), calls: [] }
  let sequence = 0
  const record = (name, ...args) => state.calls.push([name, ...args])
  const next = (prefix) => `${prefix}-new-${(sequence += 1)}`
  const find = (list, id) => {
    const entry = list.find((item) => item.id === id)
    if (!entry) throw fail(404, 'NOT_FOUND', 'Not found.')
    return entry
  }
  const partner = (id) => (id ? (({ id: key, name }) => ({ id: key, name }))(find(state.partners, id)) : null)
  const checked = (entry, version, code) => {
    if (entry.version !== version) throw fail(409, code, 'Someone else changed this. Reload it and try again.')
    entry.version += 1
    return entry
  }
  const claimView = (claim) => ({ ...clone(claim), nextStatuses: NEXT[claim.status] })
  const document = (kind, file) => ({ id: next('doc'), kind, fileName: file.name, mimeType: file.type, size: file.size, createdAt: STAMP, createdBy: BY })
  const count = (statuses) => state.claims.filter((claim) => statuses.includes(claim.status)).length
  const sum = (statuses, key) => state.claims.filter((claim) => claim.method === 'cashless' && statuses.includes(claim.status)).reduce((total, claim) => total + claim[key], 0)
  const totals = () => {
    const outstandingRequested = sum(['submitted', 'query'], 'requestedAmount')
    const outstandingApproved = sum(['approved'], 'approvedAmount')
    return {
      counts: { total: state.claims.length, draft: count(['draft']), submitted: count(['submitted']), query: count(['query']), approved: count(['approved']), rejected: count(['rejected']), settled: count(['settled']), underReview: count(['submitted', 'query']) },
      amounts: { requested: state.claims.reduce((total, claim) => total + claim.requestedAmount, 0), approvedAmount: 0, settledAmount: sum(['settled'], 'settledAmount'), outstandingRequested, outstandingApproved, outstanding: outstandingRequested + outstandingApproved },
    }
  }

  const api = {
    partners: async () => clone(state.partners),

    policies: async (patientId) => clone(state.policies.filter((policy) => policy.patientId === patientId)),
    policyRegister: async (query) => {
      record('policyRegister', query)
      const inState = (policy) => (query.state === 'archived' ? policy.archivedAt : !policy.archivedAt && (!query.state || (query.state === 'expired' ? policy.expired : !policy.expired && policy.verification === (query.state === 'active' ? 'verified' : 'pending'))))
      const rows = state.policies.filter((policy) => inState(policy) && (!query.insurerId || policy.insurer.id === query.insurerId) && (!query.query || `${policy.patient?.fullName} ${policy.policyNumber}`.toLowerCase().includes(query.query.toLowerCase())))
      return { data: clone(rows.slice((query.page - 1) * query.pageSize, query.page * query.pageSize)), meta: { total: rows.length, page: query.page, pageSize: query.pageSize } }
    },
    createPolicy: async ({ insurerId, tpaId, ...body }) => {
      record('createPolicy', { insurerId, tpaId, ...body })
      const policy = apiPolicy({ ...body, id: next('pol'), insurer: partner(insurerId), tpa: partner(tpaId) })
      state.policies.unshift(policy)
      return clone(policy)
    },
    updatePolicy: async (id, { version, insurerId, tpaId, ...body }) => {
      record('updatePolicy', id, { version, insurerId, tpaId, ...body })
      return clone(Object.assign(checked(find(state.policies, id), version, 'POLICY_CHANGED'), body, { insurer: partner(insurerId), tpa: partner(tpaId) }))
    },
    verifyPolicy: async (id, verified, version) => {
      record('verifyPolicy', id, verified, version)
      return clone(Object.assign(checked(find(state.policies, id), version, 'POLICY_CHANGED'), verified ? { verification: 'verified', verifiedAt: STAMP, verifiedBy: BY } : { verification: 'pending', verifiedAt: null, verifiedBy: null }))
    },
    archivePolicy: async (id, archived, version) => {
      record('archivePolicy', id, archived, version)
      return clone(Object.assign(checked(find(state.policies, id), version, 'POLICY_CHANGED'), { archivedAt: archived ? STAMP : null }))
    },
    policyHistory: async () => [{ id: '2', action: 'insurance.policy_updated', details: { changed: ['expiryDate'] }, at: STAMP, by: BY }, { id: '1', action: 'insurance.policy_added', details: {}, at: STAMP, by: BY }],
    addPolicyDocument: async (id, kind, file) => {
      record('addPolicyDocument', id, kind, file.name)
      const policy = find(state.policies, id)
      policy.documents.unshift(document(kind, file))
      return clone(policy)
    },
    removePolicyDocument: async (id, documentId) => {
      record('removePolicyDocument', id, documentId)
      const policy = find(state.policies, id)
      policy.documents = policy.documents.filter((entry) => entry.id !== documentId)
      return clone(policy)
    },
    policyDocumentUrl: (id, download) => `/policy-documents/${id}${download ? '?download=1' : ''}`,

    claims: async (query) => {
      record('claims', query)
      const rows = state.claims.filter((claim) => (!query.status || claim.status === query.status) && (!query.patientId || claim.patient.id === query.patientId) && (!query.query || `${claim.reference} ${claim.patient.fullName} ${claim.invoice.reference}`.toLowerCase().includes(query.query.toLowerCase())))
      const { page = 1, pageSize } = query
      return { data: rows.slice((page - 1) * pageSize, page * pageSize).map(claimView), meta: { total: rows.length, page, pageSize } }
    },
    claimSummary: async () => totals(),
    claimReport: async (query) => (record('claimReport', query), { totals: totals(), insurers: [{ ...STAR, ...totals() }], tpas: [{ ...MEDI, ...totals() }], branches: [{ id: 'b-main', name: 'Main Clinic', ...totals() }] }),
    exportClaims: async (query) => (record('exportClaims', query), state.claims.map(claimView)),
    claimInvoices: async (query) => (record('claimInvoices', query), [{ ...clone(state.options.invoice), policies: state.options.policies.length }]),
    claimOptions: async () => clone(state.options),
    claim: async (id) => claimView(find(state.claims, id)),
    createClaim: async (body) => {
      record('createClaim', body)
      const { invoiceId: _invoiceId, ...fields } = body
      const claim = apiClaim({ ...fields, id: next('clm') })
      state.claims.unshift(claim)
      return claimView(claim)
    },
    updateClaim: async (id, { version, ...body }) => {
      record('updateClaim', id, { version, ...body })
      return claimView(Object.assign(checked(find(state.claims, id), version, 'CLAIM_CHANGED'), body))
    },
    discardClaim: async (id) => {
      record('discardClaim', id)
      state.claims = state.claims.filter((claim) => claim.id !== id)
      return null
    },
    updateReferences: async (id, { version, ...body }) => {
      record('updateReferences', id, { version, ...body })
      return claimView(Object.assign(checked(find(state.claims, id), version, 'CLAIM_CHANGED'), body))
    },
    moveClaim: async (id, { to, version, remarks, ...body }) => {
      record('moveClaim', id, { to, version, remarks, ...body })
      const claim = find(state.claims, id)
      if (!NEXT[claim.status].includes(to)) throw fail(409, 'INVALID_STATUS_CHANGE', `A claim that is ${claim.status} cannot become ${to}.`)
      checked(claim, version, 'CLAIM_CHANGED')
      claim.history.unshift({ id: next('h'), fromStatus: claim.status, toStatus: to, remarks, changedAt: STAMP, changedBy: BY })
      return claimView(Object.assign(claim, body, { status: to }))
    },
    addClaimDocument: async (id, kind, file) => {
      record('addClaimDocument', id, kind, file.name)
      const claim = find(state.claims, id)
      claim.documents.unshift(document(kind, file))
      return claimView(claim)
    },
    removeClaimDocument: async (id, documentId) => {
      record('removeClaimDocument', id, documentId)
      const claim = find(state.claims, id)
      claim.documents = claim.documents.filter((entry) => entry.id !== documentId)
      return claimView(claim)
    },
    claimDocumentUrl: (id, download) => `/claim-documents/${id}${download ? '?download=1' : ''}`,
  }
  return { api, state }
}
