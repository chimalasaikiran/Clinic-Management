import { randomUUID } from 'node:crypto'
import { NhcxError, formatAbhaNumber } from './nhcx.logic'

// FHIR bundles for NHCX, after the ABDM FHIR IG 6.5.0 NHCX profiles (https://nrces.in/ndhm/fhir/r4/hcx-profile.html,
// docs.abdm.gov.in/docs/nhcx/v1/reference/fhir/*, checked 2026-12-20). Values the docs leave unsettled are named
// below and in docs/abdm-nhcx-spec-notes.md §13; NHCX's FHIR validation in the sandbox decides them.

const PROFILE = 'https://nrces.in/ndhm/fhir/r4/StructureDefinition'
// UNVERIFIED: the docs show the provider under both https://facility.abdm.gov.in and https://nhcx.abdm.gov.in, and
// the payer under https://nhcx.abdm.gov.in, https://facility.abdm.gov.in and https://irdai.gov.in.
export const PROVIDER_SYSTEM = 'https://facility.abdm.gov.in'
export const PAYER_SYSTEM = 'https://nhcx.abdm.gov.in'
const ABHA_SYSTEM = 'https://healthid.abdm.gov.in'
const IDENTIFIER_TYPE = 'http://terminology.hl7.org/CodeSystem/v2-0203'
const ORGANIZATION_TYPE = 'http://terminology.hl7.org/CodeSystem/organization-type'
// A clinic's claims are outpatient care by a professional (HL7 claim-type "professional"). UNVERIFIED: NHCX's
// examples are inpatient and use SNOMED 737481003.
const CLAIM_TYPE = { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/claim-type', code: 'professional', display: 'Professional' }] }
// Workflow ids as in NHCX's workflow sheet: 12 a new pre-authorisation, 15 a claim.
export const WORKFLOW = { preauth: '12', claim: '15' } as const

const GENDER: Record<string, string> = { male: 'male', female: 'female', other: 'other' }
const ref = (id: string) => `urn:uuid:${id}`
const inr = (value: number) => ({ value: Math.round(value * 100) / 100, currency: 'INR' })
const day = (date: Date) => date.toISOString().slice(0, 10)

export interface PatientFacts {
  mrn: string
  fullName: string
  gender: string
  dateOfBirth: Date
  mobile: string
  abhaNumber: string | null
}
export interface PolicyFacts {
  policyNumber: string
  memberId: string | null
  holderName: string
  relationship: string
  startDate: Date
  expiryDate: Date
}
export interface PartyFacts {
  // HFR ID for the provider, NHCX participant code for the payer.
  code: string
  name: string
}
export interface DocumentFacts {
  kind: string
  fileName: string
  mimeType: string
  data: Buffer
}
export interface ClaimFacts {
  use: 'preauthorization' | 'claim'
  reference: string
  createdAt: Date
  invoiceDate: Date
  treatment: string
  requestedAmount: number
  preAuthRef: string | null
  practitioner: { name: string; registration: string | null } | null
  lines: Array<{ code: string; name: string; quantity: number; unitPrice: number; total: number }>
  documents: DocumentFacts[]
}

// Attachments travel inside the encrypted message; the exchange's own size limit is not published.
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

function patientResource(id: string, patient: PatientFacts) {
  const identifier: Array<Record<string, unknown>> = [{ type: { coding: [{ system: IDENTIFIER_TYPE, code: 'MR', display: 'Medical record number' }] }, value: patient.mrn }]
  if (patient.abhaNumber) identifier.unshift({ type: { coding: [{ system: 'https://nrces.in/ndhm/fhir/r4/CodeSystem/ndhm-identifier-type-code', code: 'ABHA', display: 'Ayushman Bharat Health Account' }] }, system: ABHA_SYSTEM, value: formatAbhaNumber(patient.abhaNumber) })
  return {
    resourceType: 'Patient',
    id,
    meta: { profile: [`${PROFILE}/Patient`] },
    identifier,
    name: [{ text: patient.fullName }],
    telecom: [{ system: 'phone', value: patient.mobile, use: 'mobile' }],
    gender: GENDER[patient.gender] ?? 'unknown',
    birthDate: day(patient.dateOfBirth),
  }
}

function organisation(id: string, party: PartyFacts, kind: 'prov' | 'ins') {
  return {
    resourceType: 'Organization',
    id,
    meta: { profile: [`${PROFILE}/Organization`] },
    identifier: [{ system: kind === 'prov' ? PROVIDER_SYSTEM : PAYER_SYSTEM, value: party.code }],
    type: [{ coding: [{ system: ORGANIZATION_TYPE, code: kind, display: kind === 'prov' ? 'Healthcare Provider' : 'Insurance Company' }] }],
    name: party.name,
  }
}

function coverage(id: string, policy: PolicyFacts, patientId: string, payerId: string) {
  return {
    resourceType: 'Coverage',
    id,
    meta: { profile: [`${PROFILE}/Coverage`] },
    identifier: [{ system: 'https://nhcx.abdm.gov.in/policy', value: policy.policyNumber }],
    status: 'active',
    subscriberId: policy.memberId ?? policy.policyNumber,
    policyHolder: { display: policy.holderName },
    beneficiary: { reference: ref(patientId) },
    relationship: { text: policy.relationship },
    period: { start: day(policy.startDate), end: day(policy.expiryDate) },
    payor: [{ reference: ref(payerId) }],
  }
}

function bundle(profile: string, resources: Array<{ id: string } & Record<string, unknown>>, at: Date) {
  const id = randomUUID()
  return {
    resourceType: 'Bundle',
    id,
    meta: { profile: [`${PROFILE}/${profile}`], lastUpdated: at.toISOString() },
    identifier: { system: 'urn:ietf:rfc:3986', value: ref(id) },
    type: 'collection',
    timestamp: at.toISOString(),
    entry: resources.map((resource) => ({ fullUrl: ref(resource.id), resource })),
  }
}

// CoverageEligibilityRequestBundle: is this policy in force with this insurer, and what is left on it.
export function eligibilityBundle(input: { patient: PatientFacts; policy: PolicyFacts; provider: PartyFacts; payer: PartyFacts; at?: Date }) {
  const at = input.at ?? new Date()
  const ids = { request: randomUUID(), patient: randomUUID(), provider: randomUUID(), payer: randomUUID(), coverage: randomUUID() }
  const request = {
    resourceType: 'CoverageEligibilityRequest',
    id: ids.request,
    meta: { profile: [`${PROFILE}/CoverageEligibilityRequest`] },
    identifier: [{ system: 'urn:ietf:rfc:3986', value: ref(ids.request) }],
    status: 'active',
    priority: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/processpriority', code: 'normal' }] },
    purpose: ['validation', 'benefits'],
    patient: { reference: ref(ids.patient) },
    created: at.toISOString(),
    provider: { reference: ref(ids.provider) },
    insurer: { reference: ref(ids.payer) },
    insurance: [{ focal: true, coverage: { reference: ref(ids.coverage) } }],
  }
  return bundle('CoverageEligibilityRequestBundle', [
    request,
    patientResource(ids.patient, input.patient),
    organisation(ids.provider, input.provider, 'prov'),
    organisation(ids.payer, input.payer, 'ins'),
    coverage(ids.coverage, input.policy, ids.patient, ids.payer),
  ], at)
}

// ClaimBundle, for a pre-authorisation (use preauthorization) or a claim (use claim).
export function claimBundle(input: { claim: ClaimFacts; patient: PatientFacts; policy: PolicyFacts; provider: PartyFacts; payer: PartyFacts; at?: Date }) {
  const at = input.at ?? new Date()
  const { claim } = input
  const size = claim.documents.reduce((sum, document) => sum + document.data.length, 0)
  if (size > MAX_ATTACHMENT_BYTES) throw new NhcxError('rejected', 'DOCUMENTS_TOO_LARGE', 'The claim’s documents add up to more than 10 MB, more than one NHCX message should carry. Remove some and send again.')
  const ids = { claim: randomUUID(), patient: randomUUID(), provider: randomUUID(), payer: randomUUID(), coverage: randomUUID(), practitioner: randomUUID() }
  const resource = {
    resourceType: 'Claim',
    id: ids.claim,
    meta: { profile: [`${PROFILE}/Claim`] },
    identifier: [{ system: 'https://nhcx.abdm.gov.in/claim', value: claim.reference }],
    status: 'active',
    type: CLAIM_TYPE,
    use: claim.use,
    patient: { reference: ref(ids.patient) },
    billablePeriod: { start: day(claim.invoiceDate), end: day(claim.invoiceDate) },
    created: at.toISOString(),
    insurer: { reference: ref(ids.payer) },
    provider: { reference: ref(ids.provider) },
    priority: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/processpriority', code: 'normal' }] },
    payee: { type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/payeetype', code: 'provider' }] }, party: { reference: ref(ids.provider) } },
    ...(claim.practitioner ? { careTeam: [{ sequence: 1, provider: { reference: ref(ids.practitioner) } }] } : {}),
    supportingInfo: [
      { sequence: 1, category: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/claiminformationcategory', code: 'info' }] }, valueString: claim.treatment },
      ...claim.documents.map((document, index) => ({
        sequence: index + 2,
        category: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/claiminformationcategory', code: 'attachment' }] },
        code: { text: document.kind },
        valueAttachment: { contentType: document.mimeType, title: document.fileName, data: document.data.toString('base64') },
      })),
    ],
    insurance: [{ sequence: 1, focal: true, coverage: { reference: ref(ids.coverage) }, ...(claim.preAuthRef ? { preAuthRef: [claim.preAuthRef] } : {}) }],
    // NHCX refuses an item without an element id (PAYR-1027).
    item: claim.lines.map((line, index) => ({
      id: `item-${index + 1}`,
      sequence: index + 1,
      ...(claim.practitioner ? { careTeamSequence: [1] } : {}),
      productOrService: { coding: [{ system: 'https://nhcx.abdm.gov.in/service', code: line.code, display: line.name }], text: line.name },
      servicedDate: day(claim.invoiceDate),
      quantity: { value: line.quantity },
      unitPrice: inr(line.unitPrice),
      net: inr(line.total),
    })),
    total: inr(claim.requestedAmount),
  }
  const practitioner = claim.practitioner
    ? [{
        resourceType: 'Practitioner',
        id: ids.practitioner,
        meta: { profile: [`${PROFILE}/Practitioner`] },
        // UNVERIFIED: NHCX asks for the HPR id (PAYR-1083); the medical council registration number is sent until
        // Clinic OS records HPR ids.
        ...(claim.practitioner.registration ? { identifier: [{ type: { coding: [{ system: IDENTIFIER_TYPE, code: 'MD', display: 'Medical License number' }] }, value: claim.practitioner.registration }] } : {}),
        name: [{ text: claim.practitioner.name }],
      }]
    : []
  return bundle('ClaimBundle', [
    resource,
    patientResource(ids.patient, input.patient),
    organisation(ids.provider, input.provider, 'prov'),
    organisation(ids.payer, input.payer, 'ins'),
    coverage(ids.coverage, input.policy, ids.patient, ids.payer),
    ...practitioner,
  ], at)
}

// ─── Reading the insurer's answers ────────────────────────────────────────────

type Json = Record<string, any>

function resourcesOf(payload: unknown, type: string): Json[] {
  const record = payload as Json | null
  if (!record || typeof record !== 'object') return []
  if (record.resourceType === type) return [record]
  if (record.resourceType !== 'Bundle' || !Array.isArray(record.entry)) return []
  return record.entry.map((entry: Json) => entry?.resource).filter((resource: Json | undefined): resource is Json => resource?.resourceType === type)
}

const text = (value: unknown, length = 1000) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, length) : null)
const amount = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : null)

function errorsText(resource: Json): string | null {
  const errors = Array.isArray(resource.error) ? resource.error : []
  const parts = errors.map((error: Json) => text(error?.code?.text) ?? text(error?.code?.coding?.[0]?.display) ?? text(error?.code?.coding?.[0]?.code)).filter(Boolean)
  return parts.length ? parts.join('; ').slice(0, 1000) : null
}

export interface EligibilityAnswer {
  outcome: string | null
  inforce: boolean | null
  // What is left to use, summed over the benefits the insurer listed as allowedMoney.
  balance: number | null
  note: string | null
}

export function readEligibility(payload: unknown): EligibilityAnswer | null {
  const [response] = resourcesOf(payload, 'CoverageEligibilityResponse')
  if (!response) return null
  const insurance = Array.isArray(response.insurance) ? (response.insurance[0] as Json | undefined) : undefined
  let balance: number | null = null
  for (const item of Array.isArray(insurance?.item) ? insurance.item : []) {
    for (const benefit of Array.isArray(item?.benefit) ? item.benefit : []) {
      const allowed = amount(benefit?.allowedMoney?.value)
      if (allowed !== null) balance = (balance ?? 0) + allowed
    }
  }
  return {
    outcome: text(response.outcome, 40),
    inforce: typeof insurance?.inforce === 'boolean' ? insurance.inforce : null,
    balance,
    note: errorsText(response) ?? text(response.disposition),
  }
}

export type Decision = 'acknowledged' | 'approved' | 'query' | 'rejected'

export interface ClaimAnswer {
  decision: Decision
  outcome: string | null
  // total[category = benefit]: what the insurer approved.
  approved: number | null
  preAuthRef: string | null
  insurerReference: string | null
  note: string | null
}

// Workflow ids per NHCX's response pages: pre-auth 20 queued, 21/22 approved, 23 rejected, 24/241 queried; claim 25
// queued, 26 approved, 27 queried, 291 rejected.
const BY_WORKFLOW: Record<string, Decision> = {
  '20': 'acknowledged', '21': 'approved', '22': 'approved', '23': 'rejected', '24': 'query', '241': 'query',
  '25': 'acknowledged', '26': 'approved', '27': 'query', '291': 'rejected',
}

// What the insurer decided. The workflow id decides first; without one, the outcome and the approved amount must
// agree, because NHCX's pages disagree on whether a rejection comes as "error" or "complete". Anything unclear is
// refused, so a claim never moves on a guess.
export function readClaimAnswer(payload: unknown, workflowId: string | null): ClaimAnswer {
  const [response] = resourcesOf(payload, 'ClaimResponse')
  if (!response) throw new NhcxError('rejected', 'NO_CLAIM_RESPONSE', 'The insurer’s answer has no ClaimResponse.')
  const outcome = text(response.outcome, 40)
  const totals = Array.isArray(response.total) ? response.total : []
  const benefit = totals.find((total: Json) => (total?.category?.coding ?? []).some((coding: Json) => coding?.code === 'benefit'))
  const approved = amount(benefit?.amount?.value)
  const notes = Array.isArray(response.processNote) ? response.processNote.map((note: Json) => text(note?.text)).filter(Boolean).join('; ') : ''
  const note = (errorsText(response) ?? text(notes) ?? text(response.disposition))?.slice(0, 1000) ?? null
  let decision: Decision | undefined = workflowId ? BY_WORKFLOW[workflowId] : undefined
  if (!decision) {
    if (outcome === 'queued') decision = 'acknowledged'
    else if (outcome === 'partial') decision = 'query'
    else if (outcome === 'error') decision = 'rejected'
    else if (outcome === 'complete' && approved !== null && approved > 0) decision = 'approved'
  }
  if (!decision) throw new NhcxError('rejected', 'UNCLEAR_ANSWER', `The insurer’s answer (outcome ${outcome ?? 'missing'}) does not say clearly whether it approved, rejected or queried.`)
  if (decision === 'approved' && approved === null) throw new NhcxError('rejected', 'NO_APPROVED_AMOUNT', 'The insurer approved without giving an approved amount.')
  const preAuth = Array.isArray(response.preAuthRef) ? response.preAuthRef[0] : response.preAuthRef
  return {
    decision,
    outcome,
    approved,
    preAuthRef: text(preAuth, 80),
    insurerReference: text(Array.isArray(response.identifier) ? response.identifier[0]?.value : null, 80),
    note,
  }
}
