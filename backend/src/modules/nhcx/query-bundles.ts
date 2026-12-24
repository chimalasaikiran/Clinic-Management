import { randomUUID } from 'node:crypto'
import { DocumentFacts, MAX_ATTACHMENT_BYTES } from './claim-bundles'
import { NhcxError } from './nhcx.logic'

// Insurer queries and payment notices, after docs.abdm.gov.in/docs/nhcx/v1/reference/fhir/communication and
// .../payment-notice-and-acknowledgement (checked 2026-12-20).

type Json = Record<string, any>
const PROFILE = 'https://nrces.in/ndhm/fhir/r4/StructureDefinition'
const ref = (id: string) => `urn:uuid:${id}`

const text = (value: unknown, length = 2000) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, length) : null)
const amount = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : null)

function resources(payload: unknown): Json[] {
  const record = payload as Json | null
  if (!record || typeof record !== 'object') return []
  if (record.resourceType !== 'Bundle') return record.resourceType ? [record] : []
  return Array.isArray(record.entry) ? record.entry.map((entry: Json) => entry?.resource).filter((resource: unknown): resource is Json => Boolean(resource && typeof resource === 'object')) : []
}
// The bundle's entries with their own fullUrl, so resources sent back keep the references the insurer gave them.
function entries(payload: unknown): Array<{ fullUrl: string; resource: Json }> {
  const record = payload as Json | null
  if (!record || record.resourceType !== 'Bundle' || !Array.isArray(record.entry)) return []
  return record.entry.flatMap((entry: Json) => {
    const resource = entry?.resource
    if (!resource || typeof resource !== 'object' || resource.resourceType === 'Task') return []
    const fullUrl = text(entry.fullUrl, 300) ?? (resource.id ? `${resource.resourceType}/${resource.id}` : ref(randomUUID()))
    return [{ fullUrl, resource }]
  })
}

const ofType = (payload: unknown, type: string) => resources(payload).filter((resource) => resource.resourceType === type)

// Every claim number a bundle names: the Claim resources' identifiers and the identifiers in references to a claim.
// The clinic's claim is found by its own reference, the insurer's reference or the pre-auth reference.
export function claimNumbers(payload: unknown): string[] {
  const found = new Set<string>()
  const add = (value: unknown) => {
    const clean = text(value, 80)
    if (clean) found.add(clean)
  }
  const fromReference = (reference: Json | undefined) => {
    if (!reference || typeof reference !== 'object') return
    add(reference.identifier?.value)
  }
  for (const resource of resources(payload)) {
    if (resource.resourceType === 'Claim' || resource.resourceType === 'ClaimResponse') for (const identifier of Array.isArray(resource.identifier) ? resource.identifier : []) add(identifier?.value)
    if (resource.resourceType === 'ClaimResponse') add(resource.preAuthRef)
    for (const field of ['basedOn', 'about']) for (const item of Array.isArray(resource[field]) ? resource[field] : []) fromReference(item)
    fromReference(resource.request)
    fromReference(resource.focus)
    for (const detail of Array.isArray(resource.detail) ? resource.detail : []) fromReference(detail?.request)
    for (const entry of [...(Array.isArray(resource.input) ? resource.input : []), ...(Array.isArray(resource.output) ? resource.output : [])]) {
      const label = `${entry?.type?.text ?? ''} ${entry?.type?.coding?.[0]?.code ?? ''}`.toLowerCase()
      if (label.includes('claim')) add(entry?.valueString)
    }
  }
  return [...found]
}

// What the insurer asks: the CommunicationRequest's text (payload contentString), or its reason.
export function readQuestion(payload: unknown): string | null {
  const [request] = ofType(payload, 'CommunicationRequest')
  if (!request) return null
  const parts = (Array.isArray(request.payload) ? request.payload : []).map((item: Json) => text(item?.contentString)).filter(Boolean)
  return (parts.join('\n') || text(request.reasonCode?.[0]?.text) || text(request.note?.[0]?.text) || 'The insurer asked for more information.').slice(0, 2000)
}

export interface PaymentFacts {
  noticeAmount: number | null
  paymentAmount: number | null
  paymentDate: string | null
  utr: string | null
  deductions: Array<{ type: string; amount: number }>
}

export function readPayment(payload: unknown): PaymentFacts | null {
  const [notice] = ofType(payload, 'PaymentNotice')
  const [reconciliation] = ofType(payload, 'PaymentReconciliation')
  if (!notice && !reconciliation) return null
  const date = text(reconciliation?.paymentDate ?? notice?.paymentDate, 40)
  const identifier = reconciliation?.paymentIdentifier
  const deductions = (Array.isArray(reconciliation?.detail) ? reconciliation.detail : []).flatMap((detail: Json) => {
    const type = text(detail?.type?.text ?? detail?.type?.coding?.[0]?.code ?? detail?.type?.coding?.[0]?.display, 60)
    const value = amount(detail?.amount?.value)
    // The payment's own line is the payment, not a deduction.
    return type && value !== null && !/^payment$/i.test(type) ? [{ type, amount: value }] : []
  })
  return {
    noticeAmount: amount(notice?.amount?.value),
    paymentAmount: amount(reconciliation?.paymentAmount?.value) ?? amount(notice?.amount?.value),
    paymentDate: date && /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : null,
    utr: text(identifier?.value, 80),
    deductions,
  }
}

// The workflow ids NHCX's payment page names.
export const PAYMENT_STAGE: Record<string, string> = { '30': 'initiated', '31': 'processed', '33': 'settled' }

// The clinic's answer: the insurer's resources sent back as received, with a Task (deliver, completed) and the
// Communication carrying the text and the chosen documents.
export function communicationReply(request: unknown, reply: string, documents: DocumentFacts[], at = new Date()) {
  const size = documents.reduce((sum, document) => sum + document.data.length, 0)
  if (size > MAX_ATTACHMENT_BYTES) throw new NhcxError('rejected', 'DOCUMENTS_TOO_LARGE', 'The chosen documents add up to more than 10 MB. Send fewer at a time.')
  const echoed = entries(request)
  const askedRef = echoed.find((entry) => entry.resource.resourceType === 'CommunicationRequest')?.fullUrl ?? null
  const ids = { task: randomUUID(), communication: randomUUID() }
  const communication = {
    resourceType: 'Communication',
    id: ids.communication,
    meta: { profile: [`${PROFILE}/Communication`] },
    status: 'completed',
    ...(askedRef ? { basedOn: [{ reference: askedRef }] } : {}),
    sent: at.toISOString(),
    payload: [
      { contentString: reply },
      ...documents.map((document) => ({ contentAttachment: { contentType: document.mimeType, title: document.fileName, data: document.data.toString('base64') } })),
    ],
  }
  const task = {
    resourceType: 'Task',
    id: ids.task,
    meta: { profile: [`${PROFILE}/Task`] },
    status: 'completed',
    intent: 'order',
    code: { coding: [{ system: 'https://nrces.in/ndhm/fhir/r4/CodeSystem/ndhm-task-codes', code: 'deliver' }] },
    authoredOn: at.toISOString(),
    input: [{ type: { text: 'include' }, valueReference: { reference: ref(ids.communication) } }],
  }
  return bundle('TaskBundle', [{ fullUrl: ref(ids.task), resource: task }, { fullUrl: ref(ids.communication), resource: communication }, ...echoed], at)
}

// The acknowledgement of a payment notice: receipt, not agreement.
export function paymentAcknowledgement(request: unknown, claimNumber: string | null, at = new Date()) {
  const notice = entries(request).find((entry) => entry.resource.resourceType === 'PaymentNotice')
  const id = randomUUID()
  const task = {
    resourceType: 'Task',
    id,
    meta: { profile: [`${PROFILE}/Task`] },
    status: 'completed',
    intent: 'order',
    code: { coding: [{ system: 'https://nrces.in/ndhm/fhir/r4/CodeSystem/ndhm-task-codes', code: 'status' }] },
    ...(notice ? { focus: { reference: notice.fullUrl } } : {}),
    authoredOn: at.toISOString(),
    output: [
      { type: { text: 'paymentack' }, valueBoolean: true },
      ...(claimNumber ? [{ type: { text: 'claimNumber' }, valueString: claimNumber }] : []),
    ],
  }
  return bundle('TaskBundle', [{ fullUrl: ref(id), resource: task }], at)
}

function bundle(profile: string, items: Array<{ fullUrl: string; resource: Json }>, at: Date) {
  const id = randomUUID()
  return {
    resourceType: 'Bundle',
    id,
    meta: { profile: [`${PROFILE}/${profile}`], lastUpdated: at.toISOString() },
    identifier: { system: 'urn:ietf:rfc:3986', value: ref(id) },
    type: 'collection',
    timestamp: at.toISOString(),
    entry: items,
  }
}
