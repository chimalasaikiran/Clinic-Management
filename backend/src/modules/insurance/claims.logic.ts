import type { ClaimStatus } from '../../generated/prisma/client'
import { sniffImage } from '../content/content.logic'
import { ClaimMethod, DocumentMime, MAX_IMAGE_BYTES, MAX_PDF_BYTES } from './insurance.constants'

// The rules of a claim, without the database. Amounts are in paise and dates are YYYY-MM-DD, so both compare directly.

const NEXT: Record<ClaimStatus, readonly ClaimStatus[]> = {
  draft: ['submitted'],
  submitted: ['query', 'approved', 'rejected'],
  // Back to submitted once the query is answered.
  query: ['submitted', 'approved', 'rejected'],
  approved: ['settled'],
  rejected: [],
  settled: [],
}
export const nextStatuses = (status: ClaimStatus) => NEXT[status]
export const canMove = (from: ClaimStatus, to: ClaimStatus) => NEXT[from].includes(to)

// Which kind of care in an agreement covers each service category. Consumables go with whatever else was provided.
const COVERAGE_OF: Record<string, string> = {
  Consultation: 'opd',
  'Therapy & Allied Health': 'opd',
  'Diagnostic & Lab': 'diagnostics',
  Procedure: 'daycare',
}
const CONSUMABLES = 'Consumables & Supplies'

export interface ClaimLine {
  category: string
  total: number
}

// How much of an invoice an agreement covers. Nothing is covered when only the consumables would be.
export function coveredAmount(lines: ClaimLine[], coverage: readonly string[]) {
  const covered = lines.filter((line) => coverage.includes(COVERAGE_OF[line.category] ?? ''))
  if (!covered.length) return 0
  return [...covered, ...lines.filter((line) => line.category === CONSUMABLES)].reduce((sum, line) => sum + line.total, 0)
}

export interface PolicyFacts {
  insurerId: string
  tpaId: string | null
  startDate: string
  expiryDate: string
  cashless: boolean
  reimbursement: boolean
  archived: boolean
}

export interface AgreementFacts {
  insurerId: string
  tpaId: string | null
  status: string
  startDate: string
  endDate: string
  branchIds: readonly string[]
  coverage: readonly string[]
  methods: readonly string[]
}

export interface InvoiceFacts {
  branchId: string
  date: string
  balance: number
  lines: ClaimLine[]
}

export function policyIssues(policy: PolicyFacts, invoiceDate: string, today: string): string[] {
  const issues: string[] = []
  if (policy.archived) issues.push('This policy is archived.')
  if (policy.expiryDate < today) issues.push('This policy has expired.')
  if (policy.startDate > invoiceDate || policy.expiryDate < invoiceDate) issues.push('The policy did not cover the invoice date.')
  if (!policy.cashless && !policy.reimbursement) issues.push('The policy is not marked as eligible for cashless or reimbursement claims.')
  return issues
}

export function agreementIssues(agreement: AgreementFacts, policy: PolicyFacts, invoice: InvoiceFacts, today: string): string[] {
  const issues: string[] = []
  if (agreement.insurerId !== policy.insurerId) issues.push('The agreement is with a different insurer.')
  if (agreement.tpaId && policy.tpaId && agreement.tpaId !== policy.tpaId) issues.push('The agreement uses a different TPA.')
  if (agreement.status !== 'active' || agreement.endDate < today) issues.push('The agreement is not active.')
  else if (agreement.startDate > today) issues.push('The agreement has not started yet.')
  if (!agreement.branchIds.includes(invoice.branchId)) issues.push('The agreement does not cover this branch.')
  if (!coveredAmount(invoice.lines, agreement.coverage)) issues.push('The agreement does not cover the services on this invoice.')
  return issues
}

// Ways this policy can be claimed under this agreement.
export const claimMethods = (agreement: AgreementFacts, policy: PolicyFacts): ClaimMethod[] =>
  (['cashless', 'reimbursement'] as const).filter((method) => policy[method] && agreement.methods.includes(method))

// The most that can be requested: what the agreement covers and, for cashless, what is still unpaid, because the
// insurer pays the clinic and cannot be asked for money the patient has already paid.
export function claimableAmount(invoice: InvoiceFacts, agreement: AgreementFacts, method: ClaimMethod) {
  const covered = coveredAmount(invoice.lines, agreement.coverage)
  return method === 'cashless' ? Math.max(0, Math.min(covered, invoice.balance)) : covered
}

// "SH12345678" -> "••••5678", for people who can see a policy but do not work with it.
export const maskNumber = (value: string) => `••••${value.slice(-Math.min(4, Math.floor(value.length / 2)))}`

// The file type from its first bytes; the declared type and the name are not trusted.
export function sniffDocument(bytes: Buffer): DocumentMime | null {
  return bytes.subarray(0, 5).toString('latin1') === '%PDF-' ? 'application/pdf' : sniffImage(bytes)
}
export const maxBytes = (mimeType: DocumentMime) => (mimeType === 'application/pdf' ? MAX_PDF_BYTES : MAX_IMAGE_BYTES)

export interface ClaimGroup {
  status: ClaimStatus
  method: string
  count: number
  requested: number
  approved: number
  settled: number
}

// Totals for the dashboard and reports. Only cashless claims are owed to the clinic: a reimbursement is paid to the patient.
export function claimTotals(groups: ClaimGroup[]) {
  const counts = { draft: 0, submitted: 0, query: 0, approved: 0, rejected: 0, settled: 0 }
  const amounts = { requested: 0, approvedAmount: 0, settledAmount: 0, outstandingRequested: 0, outstandingApproved: 0 }
  for (const group of groups) {
    counts[group.status] += group.count
    amounts.requested += group.requested
    amounts.approvedAmount += group.approved
    amounts.settledAmount += group.settled
    if (group.method !== 'cashless') continue
    if (group.status === 'submitted' || group.status === 'query') amounts.outstandingRequested += group.requested
    if (group.status === 'approved') amounts.outstandingApproved += group.approved
  }
  return { counts: { total: groups.reduce((sum, group) => sum + group.count, 0), ...counts, underReview: counts.submitted + counts.query }, amounts: { ...amounts, outstanding: amounts.outstandingRequested + amounts.outstandingApproved } }
}
