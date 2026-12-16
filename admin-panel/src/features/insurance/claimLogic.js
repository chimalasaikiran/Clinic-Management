import { isBlank } from '../../lib/validators'
import { formatINR } from '../patients/format'

// Option lists match backend/src/modules/insurance/insurance.constants.ts.
export const RELATIONSHIPS = ['Self', 'Spouse', 'Child', 'Parent', 'Sibling', 'Employee', 'Other']
export const POLICY_TYPES = ['Individual', 'Family floater', 'Corporate / group', 'Government scheme', 'Senior citizen', 'Other']
export const POLICY_DOCUMENTS = { card_front: 'Insurance card – front', card_back: 'Insurance card – back', other: 'Other document' }
export const CLAIM_DOCUMENTS = {
  insurance_card: 'Insurance card', invoice: 'Invoice', treatment_notes: 'Treatment notes', prescription: 'Prescription', medical_report: 'Medical report', discharge_summary: 'Discharge summary', other: 'Other document',
}
export const TREATMENT_DOCUMENTS = ['treatment_notes', 'prescription', 'medical_report', 'discharge_summary']
export const METHODS = { cashless: 'Cashless', reimbursement: 'Reimbursement' }

export const CLAIM_STATUS = {
  draft: { label: 'Draft', tone: 'neutral', action: 'Move to draft' },
  submitted: { label: 'Submitted', tone: 'info', action: 'Mark as submitted' },
  query: { label: 'Query raised', tone: 'warning', action: 'Record a query' },
  approved: { label: 'Approved', tone: 'brand', action: 'Record approval' },
  rejected: { label: 'Rejected', tone: 'danger', action: 'Record rejection' },
  settled: { label: 'Settled', tone: 'success', action: 'Record settlement' },
}
export const AGREEMENT_STATUS = {
  draft: { label: 'Draft', tone: 'neutral' },
  active: { label: 'Active', tone: 'success' },
  expired: { label: 'Expired', tone: 'warning' },
  ended: { label: 'Ended', tone: 'danger' },
}

// "16 Dec 2026, 10:30 am" in clinic time.
export const stamp = (iso) => new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })
export const rupees = (value) => (value === null || value === undefined ? '—' : formatINR(value, 2))
export const fileSize = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`)

const MB = 1024 * 1024
export const DOCUMENT_ACCEPT = 'application/pdf,image/jpeg,image/png,image/webp'

// Why a chosen file cannot be uploaded, or ''.
export function documentFileError(file) {
  if (!DOCUMENT_ACCEPT.split(',').includes(file.type)) return 'Choose a PDF, JPG, PNG or WebP file.'
  if (!file.size) return 'This file is empty.'
  if (file.type === 'application/pdf') return file.size > 10 * MB ? 'A PDF can be at most 10 MB.' : ''
  return file.size > 5 * MB ? 'An image can be at most 5 MB.' : ''
}

// A typed amount as a number, or null when it is not one the API accepts.
export function amountOf(text) {
  const value = String(text ?? '').trim()
  return /^\d{1,10}(\.\d{1,2})?$/.test(value) ? Number(value) : null
}

// ─── Policies ──────────────────────────────────────────────────────────────

export const policyValues = (policy) => ({
  insurerId: policy?.insurer.id ?? '', tpaId: policy?.tpa?.id ?? '', policyNumber: policy?.policyNumber ?? '', memberId: policy?.memberId ?? '', holderName: policy?.holderName ?? '', relationship: policy?.relationship ?? 'Self',
  startDate: policy?.startDate ?? '', expiryDate: policy?.expiryDate ?? '', sumInsured: policy ? String(policy.sumInsured) : '', availableCover: policy?.availableCover === null || !policy ? '' : String(policy.availableCover),
  policyType: policy?.policyType ?? '', cashless: policy?.cashless ?? false, reimbursement: policy?.reimbursement ?? false,
})

export function validatePolicy(values) {
  const errors = {}
  if (!values.insurerId) errors.insurerId = 'Choose the insurer.'
  if (values.policyNumber.trim().length < 4) errors.policyNumber = 'Enter the policy number.'
  if (isBlank(values.holderName)) errors.holderName = 'Enter the policyholder’s name.'
  if (!values.startDate) errors.startDate = 'Pick the start date.'
  if (!values.expiryDate) errors.expiryDate = 'Pick the expiry date.'
  else if (values.startDate && values.expiryDate < values.startDate) errors.expiryDate = 'The expiry date must not be before the start date.'
  if (!values.policyType) errors.policyType = 'Choose the policy type.'
  const sum = amountOf(values.sumInsured)
  if (!sum) errors.sumInsured = 'Enter the sum insured.'
  if (!isBlank(values.availableCover)) {
    const cover = amountOf(values.availableCover)
    if (cover === null) errors.availableCover = 'Enter an amount, or leave it empty.'
    else if (sum && cover > sum) errors.availableCover = 'Available cover cannot be more than the sum insured.'
  }
  return errors
}

export const policyRequest = (values) => ({
  ...values, tpaId: values.tpaId || null, policyNumber: values.policyNumber.trim(), memberId: values.memberId.trim() || null, holderName: values.holderName.trim(),
  sumInsured: amountOf(values.sumInsured), availableCover: isBlank(values.availableCover) ? null : amountOf(values.availableCover),
})

const POLICY_EVENTS = {
  added: 'Policy added', updated: 'Details changed', verified: 'Marked as verified', unverified: 'Marked as pending', archived: 'Archived', restored: 'Restored', document_added: 'Document added', document_removed: 'Document removed',
}
const FIELD_NAMES = {
  insurerId: 'insurer', tpaId: 'TPA', policyNumber: 'policy number', memberId: 'member ID', holderName: 'policyholder', relationship: 'relationship', startDate: 'start date', expiryDate: 'expiry date',
  sumInsured: 'sum insured', availableCover: 'available cover', policyType: 'policy type', cashless: 'cashless', reimbursement: 'reimbursement',
}
export function policyEvent({ action, details }) {
  const event = action.replace('insurance.policy_', '')
  const what = details?.changed?.map((key) => FIELD_NAMES[key] ?? key).join(', ') || POLICY_DOCUMENTS[details?.kind]
  return `${POLICY_EVENTS[event] ?? event}${what ? `: ${what}` : ''}`
}

export const policyStatus = (policy) => {
  if (policy.archivedAt) return { label: 'Archived', tone: 'neutral' }
  if (policy.expired) return { label: 'Expired', tone: 'danger' }
  return policy.verification === 'verified' ? { label: 'Verified', tone: 'success' } : { label: 'Verification pending', tone: 'warning' }
}

// ─── Claims ────────────────────────────────────────────────────────────────

// The most that can be claimed with the chosen policy, agreement and method, or null until they are chosen.
export function claimChoice(options, values) {
  const policy = options?.policies.find((entry) => entry.id === values.policyId) ?? null
  const agreement = policy?.agreements.find((entry) => entry.id === values.agreementId) ?? null
  const method = agreement?.methods.find((entry) => entry.method === values.method) ?? null
  return { policy, agreement, method, claimable: method?.claimable ?? null }
}

export function validateClaim(values, options) {
  const errors = {}
  const { policy, agreement, claimable } = claimChoice(options, values)
  if (!policy) errors.policyId = 'Choose the insurance policy.'
  else if (policy.issues.length) errors.policyId = policy.issues[0]
  if (!agreement) errors.agreementId = 'Choose the insurance agreement.'
  else if (agreement.issues.length) errors.agreementId = agreement.issues[0]
  if (claimable === null) errors.method = 'Choose cashless or reimbursement.'
  if (isBlank(values.treatment)) errors.treatment = 'Describe the treatment.'
  const amount = amountOf(values.requestedAmount)
  if (!amount) errors.requestedAmount = 'Enter the amount to claim.'
  else if (claimable !== null && amount > claimable) errors.requestedAmount = claimable ? `At most ${rupees(claimable)} can be claimed this way.` : 'Nothing is left to pay on this invoice, so it cannot be claimed cashless.'
  return errors
}

export const claimRequest = (values) => ({
  policyId: values.policyId, agreementId: values.agreementId, method: values.method, practitionerId: values.practitionerId || null, treatment: values.treatment.trim(), requestedAmount: amountOf(values.requestedAmount), staffNotes: values.staffNotes.trim(),
})

// What the dialog for each new status starts with.
export const statusValues = (claim, today) => ({
  submittedOn: today, insurerReference: claim.insurerReference ?? '', tpaReference: claim.tpaReference ?? '', queryDetails: '', approvedAmount: String(claim.requestedAmount), patientResponsibility: '', decidedOn: today,
  rejectionReason: '', settledAmount: claim.approvedAmount === null ? '' : String(claim.approvedAmount), settledOn: today, settlementReference: '', remarks: '',
})

export function validateStatus(to, values, claim, today) {
  const errors = {}
  const date = (key, earliest, early) => {
    if (!values[key]) errors[key] = 'Pick the date.'
    else if (values[key] > today) errors[key] = 'The date cannot be in the future.'
    else if (values[key] < earliest) errors[key] = early
  }
  if (to === 'submitted') {
    if (isBlank(values.insurerReference) && isBlank(values.tpaReference)) errors.insurerReference = 'Enter the insurer or TPA reference.'
    if (!claim.submittedOn) date('submittedOn', claim.invoice.date, 'The claim cannot be submitted before its invoice date.')
  }
  if (to === 'query' && isBlank(values.queryDetails)) errors.queryDetails = 'Enter what the insurer asked for.'
  if (to === 'approved') {
    const approved = amountOf(values.approvedAmount)
    if (!approved) errors.approvedAmount = 'Enter the approved amount.'
    else if (approved > claim.requestedAmount) errors.approvedAmount = `This cannot be more than the ${rupees(claim.requestedAmount)} requested.`
    if (!isBlank(values.patientResponsibility) && amountOf(values.patientResponsibility) === null) errors.patientResponsibility = 'Enter an amount, or leave it empty.'
    date('decidedOn', claim.submittedOn, 'The approval cannot be before the submission.')
  }
  if (to === 'rejected') {
    if (isBlank(values.rejectionReason)) errors.rejectionReason = 'Enter the reason for the rejection.'
    date('decidedOn', claim.submittedOn, 'The rejection cannot be before the submission.')
  }
  if (to === 'settled') {
    const settled = amountOf(values.settledAmount)
    if (!settled) errors.settledAmount = 'Enter the amount received.'
    else if (settled > claim.approvedAmount) errors.settledAmount = `This cannot be more than the ${rupees(claim.approvedAmount)} approved.`
    else if (settled < claim.approvedAmount && isBlank(values.remarks)) errors.remarks = 'Explain why less than the approved amount was received, for example TDS.'
    if (isBlank(values.settlementReference)) errors.settlementReference = 'Enter the payment reference (UTR).'
    date('settledOn', claim.decidedOn, 'The settlement cannot be before the approval.')
  }
  return errors
}

export function statusRequest(to, values, claim) {
  const common = { to, version: claim.version, remarks: values.remarks.trim() }
  switch (to) {
    case 'submitted':
      return { ...common, insurerReference: values.insurerReference.trim() || null, tpaReference: values.tpaReference.trim() || null, ...(claim.submittedOn ? {} : { submittedOn: values.submittedOn }) }
    case 'query':
      return { ...common, queryDetails: values.queryDetails.trim() }
    case 'approved':
      return { ...common, approvedAmount: amountOf(values.approvedAmount), patientResponsibility: isBlank(values.patientResponsibility) ? null : amountOf(values.patientResponsibility), decidedOn: values.decidedOn }
    case 'rejected':
      return { ...common, rejectionReason: values.rejectionReason.trim(), decidedOn: values.decidedOn }
    default:
      return { ...common, settledAmount: amountOf(values.settledAmount), settledOn: values.settledOn, settlementReference: values.settlementReference.trim() }
  }
}

const CSV_HEADINGS = ['Claim', 'Patient', 'Patient ID', 'Insurer', 'TPA', 'Branch', 'Invoice', 'Method', 'Status', 'Invoice amount', 'Requested', 'Approved', 'Settled', 'Submitted on', 'Decided on', 'Settled on']
export const claimCsv = (claims) => [
  CSV_HEADINGS,
  ...claims.map((claim) => [
    claim.reference, claim.patient.fullName, claim.patient.mrn, claim.insurer.name, claim.tpa?.name ?? '', claim.branch.name, claim.invoice.reference, METHODS[claim.method], CLAIM_STATUS[claim.status].label,
    claim.invoiceAmount, claim.requestedAmount, claim.approvedAmount, claim.settledAmount, claim.submittedOn, claim.decidedOn, claim.settledOn,
  ]),
]
