// Option lists shared with the web app (admin-panel/src/features/insurance/claimLogic.js); the API validates against them.

export const RELATIONSHIPS = ['Self', 'Spouse', 'Child', 'Parent', 'Sibling', 'Employee', 'Other'] as const
export const POLICY_TYPES = ['Individual', 'Family floater', 'Corporate / group', 'Government scheme', 'Senior citizen', 'Other'] as const
export const POLICY_DOCUMENT_KINDS = ['card_front', 'card_back', 'other'] as const
export const CLAIM_DOCUMENT_KINDS = ['insurance_card', 'invoice', 'treatment_notes', 'prescription', 'medical_report', 'discharge_summary', 'other'] as const
// What someone who treats the patient may add without working claims themselves.
export const TREATMENT_DOCUMENT_KINDS: readonly string[] = ['treatment_notes', 'prescription', 'medical_report', 'discharge_summary']

export const CLAIM_STATUSES = ['draft', 'submitted', 'query', 'approved', 'rejected', 'settled'] as const
export const CLAIM_METHODS = ['cashless', 'reimbursement'] as const

export type ClaimMethod = (typeof CLAIM_METHODS)[number]
export type DocumentMime = 'application/pdf' | 'image/jpeg' | 'image/png' | 'image/webp'

export const MAX_PDF_BYTES = 10 * 1024 * 1024
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_DOCUMENTS = 30
export const MAX_EXPORT_ROWS = 5000
