import { z } from 'zod'
import { isoDate, optionalText, pagination, uuid } from '../../common/validation/validation'
import { CLAIM_DOCUMENT_KINDS, CLAIM_METHODS, CLAIM_STATUSES, POLICY_DOCUMENT_KINDS, POLICY_TYPES, RELATIONSHIPS } from './insurance.constants'

const version = z.number().int().min(1)
const MAX_AMOUNT = 9_999_999_999
const twoDecimals = (value: number) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-4
const amount = (message: string) => z.number({ error: message }).positive(message).max(MAX_AMOUNT, 'This amount is too large.').refine(twoDecimals, 'Use at most 2 decimal places.')
const optionalAmount = z.number().min(0, 'Enter zero or more.').max(MAX_AMOUNT, 'This amount is too large.').refine(twoDecimals, 'Use at most 2 decimal places.').nullish().transform((value) => value ?? null)
const optionalId = uuid.nullish().transform((value) => value ?? null)
const text = (message: string, max: number) => z.string({ error: message }).trim().min(1, message).max(max, `Use at most ${max} characters.`)
const freeText = (max: number) => z.string().trim().max(max, `Use at most ${max} characters.`).default('')

const policyFields = z.object({
  insurerId: z.uuid('Choose the insurer.'),
  tpaId: optionalId,
  policyNumber: z.string({ error: 'Enter the policy number.' }).trim().toUpperCase().min(4, 'Enter the policy number.').max(60, 'Use at most 60 characters.'),
  memberId: optionalText(60),
  holderName: text('Enter the policyholder’s name.', 120),
  relationship: z.enum(RELATIONSHIPS, { error: 'Choose the relationship.' }),
  startDate: isoDate,
  expiryDate: isoDate,
  sumInsured: amount('Enter the sum insured.'),
  availableCover: optionalAmount,
  policyType: z.enum(POLICY_TYPES, { error: 'Choose the policy type.' }),
  cashless: z.boolean(),
  reimbursement: z.boolean(),
})
const checkPolicy = (value: z.infer<typeof policyFields>, ctx: z.RefinementCtx) => {
  if (value.expiryDate < value.startDate) ctx.addIssue({ code: 'custom', path: ['expiryDate'], message: 'The expiry date must not be before the start date.' })
  if (value.availableCover !== null && value.availableCover > value.sumInsured) ctx.addIssue({ code: 'custom', path: ['availableCover'], message: 'Available cover cannot be more than the sum insured.' })
}
export const createPolicySchema = policyFields.extend({ patientId: uuid }).superRefine(checkPolicy)
export const updatePolicySchema = policyFields.extend({ version }).superRefine(checkPolicy)
export const verifyPolicySchema = z.object({ verified: z.boolean(), version })
export const archivePolicySchema = z.object({ archived: z.boolean(), version })
export const policyQuerySchema = z.object({ patientId: uuid })
// The clinic-wide register of policies. "active" is verified and in date; "pending" still needs verifying.
export const policyRegisterSchema = pagination().extend({
  query: z.string().trim().max(120).default(''),
  insurerId: uuid.optional(),
  tpaId: uuid.optional(),
  state: z.enum(['active', 'pending', 'expired', 'archived']).optional(),
})
export const policyDocumentQuery = z.object({ kind: z.enum(POLICY_DOCUMENT_KINDS, { error: 'Choose what the document is.' }) })
export const claimDocumentQuery = z.object({ kind: z.enum(CLAIM_DOCUMENT_KINDS, { error: 'Choose what the document is.' }) })
export const downloadQuery = z.object({ download: z.literal('1').optional() })

const claimFields = {
  policyId: z.uuid('Choose the insurance policy.'),
  agreementId: z.uuid('Choose the insurance agreement.'),
  method: z.enum(CLAIM_METHODS, { error: 'Choose cashless or reimbursement.' }),
  practitionerId: optionalId,
  treatment: text('Describe the treatment.', 1000),
  requestedAmount: amount('Enter the amount to claim.'),
  staffNotes: freeText(2000),
}
export const createClaimSchema = z.object({ invoiceId: uuid, ...claimFields })
export const updateClaimSchema = z.object({ ...claimFields, version })
export const claimReferencesSchema = z.object({ insurerReference: optionalText(80), tpaReference: optionalText(80), staffNotes: freeText(2000), version })
export const optionsQuerySchema = z.object({ invoiceId: uuid })
export const invoiceSearchSchema = z.object({ query: z.string().trim().max(120).default(''), patientId: uuid.optional() })

const move = { version, remarks: freeText(1000) }
export const claimStatusSchema = z.discriminatedUnion('to', [
  z.object({ to: z.literal('submitted'), submittedOn: isoDate.optional(), insurerReference: optionalText(80), tpaReference: optionalText(80), ...move }),
  z.object({ to: z.literal('query'), queryDetails: text('Enter what the insurer asked for.', 1000), ...move }),
  z.object({ to: z.literal('approved'), approvedAmount: amount('Enter the approved amount.'), patientResponsibility: optionalAmount, decidedOn: isoDate, ...move }),
  z.object({ to: z.literal('rejected'), rejectionReason: text('Enter the reason for the rejection.', 1000), decidedOn: isoDate, ...move }),
  z.object({ to: z.literal('settled'), settledAmount: amount('Enter the amount received.'), settledOn: isoDate, settlementReference: text('Enter the payment reference (UTR).', 80), ...move }),
])

const filters = {
  insurerId: uuid.optional(),
  tpaId: uuid.optional(),
  branchId: uuid.optional(),
  patientId: uuid.optional(),
  // The days the claims were created.
  from: isoDate.optional(),
  to: isoDate.optional(),
}
export const claimFilterSchema = z.object(filters)
const searchable = { ...filters, query: z.string().trim().max(120).default(''), status: z.enum([...CLAIM_STATUSES, 'under_review']).optional() }
export const claimSearchSchema = z.object(searchable)
export const claimListSchema = pagination().extend({
  ...searchable,
  sort: z.enum(['createdAt', 'submittedOn', 'requestedAmount', 'approvedAmount', 'reference']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
})

export type PolicyRegisterQuery = z.infer<typeof policyRegisterSchema>
export type CreatePolicyInput = z.infer<typeof createPolicySchema>
export type UpdatePolicyInput = z.infer<typeof updatePolicySchema>
export type CreateClaimInput = z.infer<typeof createClaimSchema>
export type UpdateClaimInput = z.infer<typeof updateClaimSchema>
export type ClaimReferencesInput = z.infer<typeof claimReferencesSchema>
export type ClaimStatusInput = z.infer<typeof claimStatusSchema>
export type ClaimFilter = z.infer<typeof claimFilterSchema>
export type ClaimSearch = z.infer<typeof claimSearchSchema>
export type ClaimListQuery = z.infer<typeof claimListSchema>
