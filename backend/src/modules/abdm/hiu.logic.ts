import { createHash } from 'node:crypto'
import { abdmDate } from './consent.logic'

// Rules for requesting records as HIU (M3) that need no database. Shapes are from ABDM's HIE-CM v3 reference and NHA's
// ABDM-wrapper (v3/hiu), as summarised in docs/abdm-nhcx-spec-notes.md §7.

const text = (value: unknown, max = 200) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)
const record = (value: unknown): Record<string, any> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {})
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

// The record types ABDM defines. A request may ask for any of them; what arrives depends on the other facility.
export const HI_TYPES = ['OPConsultation', 'Prescription', 'DiagnosticReport', 'DischargeSummary', 'ImmunizationRecord', 'HealthDocumentRecord', 'WellnessRecord', 'Invoice'] as const
export type RequestableHiType = (typeof HI_TYPES)[number]

// Clinic OS asks only for care management: the doctor treating the patient wants their history.
export const PURPOSE = { code: 'CAREMGT', text: 'Care Management', refUri: 'http://terminology.hl7.org/ValueSet/v3-PurposeOfUse' } as const

// How long received records may be kept, and how far back a request may reach.
export const MAX_KEEP_DAYS = 365
export const MAX_RANGE_YEARS = 20
// A data request whose records have not all arrived by then is given up.
export const DATA_WAIT_MS = 60 * 60_000
// The key we send for a data request is valid this long; the facility must push before it expires.
export const KEY_VALID_MS = 24 * 60 * 60_000
// More pages than this, or entries per page, is not a real transfer.
export const MAX_PAGES = 200
export const MAX_ENTRIES = 50

export interface ConsentRequestInput {
  facilityId: string
  abhaAddress: string
  hiTypes: readonly string[]
  dateFrom: Date
  dateTo: Date
  eraseAt: Date
  requesterName: string
  requesterRegNo: string
}

export function consentRequestBody(input: ConsentRequestInput, now = new Date()) {
  return {
    timestamp: now.toISOString(),
    consent: {
      purpose: PURPOSE,
      patient: { id: input.abhaAddress },
      hiu: { id: input.facilityId },
      // A registration number with a medical council: ABDM's examples use REGNO with the NMC/MCI system.
      requester: { name: input.requesterName, identifier: { type: 'REGNO', value: input.requesterRegNo, system: 'https://www.mciindia.org' } },
      hiTypes: [...input.hiTypes],
      permission: {
        accessMode: 'VIEW',
        dateRange: { from: input.dateFrom.toISOString(), to: input.dateTo.toISOString() },
        dataEraseAt: input.eraseAt.toISOString(),
        frequency: { unit: 'HOUR', value: 1, repeats: 0 },
      },
    },
  }
}

// on-init: ABDM's id for our request.
export const readConsentRequestId = (body: unknown) => text(record(record(body).consentRequest).id, 64)

export type HiuConsentStatus = 'GRANTED' | 'DENIED' | 'REVOKED' | 'EXPIRED' | 'REQUESTED'
const STATUSES = new Set<string>(['GRANTED', 'DENIED', 'REVOKED', 'EXPIRED', 'REQUESTED'])

export interface ConsentNews {
  consentRequestId: string | null
  status: HiuConsentStatus
  artefactIds: string[]
}

// The notification about a request (notify) and the answer to a status check (on-status) carry the same news.
export function readConsentNews(body: unknown): ConsentNews | { problem: string } {
  const root = record(body)
  const holder = Object.keys(record(root.notification)).length ? record(root.notification) : record(root.consentRequest)
  const status = text(holder.status, 20)?.toUpperCase() ?? ''
  if (!STATUSES.has(status)) return { problem: `unknown status ${status || '(none)'}` }
  const artefactIds = list(holder.consentArtefacts).flatMap((entry) => (text(record(entry).id, 64) ? [text(record(entry).id, 64)!] : []))
  return { consentRequestId: text(holder.consentRequestId, 64) ?? text(holder.id, 64), status: status as HiuConsentStatus, artefactIds }
}

export interface FetchedConsent {
  status: string
  consentId: string
  abhaAddress: string | null
  hipId: string | null
  hipName: string | null
  hiTypes: string[]
  careContexts: string[]
  dateFrom: Date | null
  dateTo: Date | null
  eraseAt: Date | null
  signature: string | null
  detail: unknown
}

// on-fetch: what the patient granted to one facility. NHA's wrapper reads the signature inside consentDetail; ABDM's
// reference puts it beside it. Both are read.
export function readFetchedConsent(body: unknown): FetchedConsent | { problem: string } {
  const consent = record(record(body).consent)
  const detail = record(consent.consentDetail)
  const consentId = text(detail.consentId, 64)
  if (!consentId) return { problem: 'no consent detail' }
  const permission = record(detail.permission)
  return {
    status: text(consent.status, 20)?.toUpperCase() ?? 'GRANTED',
    consentId,
    abhaAddress: text(record(detail.patient).id, 100),
    hipId: text(record(detail.hip).id, 80),
    hipName: text(record(detail.hip).name, 200),
    hiTypes: list(detail.hiTypes).flatMap((type) => (text(type, 40) ? [text(type, 40)!] : [])),
    careContexts: list(detail.careContexts).flatMap((entry) => (text(record(entry).careContextReference, 200) ? [text(record(entry).careContextReference, 200)!] : [])),
    dateFrom: abdmDate(record(permission.dateRange).from),
    dateTo: abdmDate(record(permission.dateRange).to),
    eraseAt: abdmDate(permission.dataEraseAt),
    signature: text(consent.signature, 4000) ?? text(detail.signature, 4000),
    detail,
  }
}

// on-request: ABDM's transaction id for the data flow.
export function readDataRequestAnswer(body: unknown) {
  const hiRequest = record(record(body).hiRequest)
  return { transactionId: text(hiRequest.transactionId, 64), sessionStatus: text(hiRequest.sessionStatus, 20)?.toUpperCase() ?? null }
}

export interface PushedEntry {
  content: string
  checksum: string | null
  careContextReference: string
}

export interface PushedPage {
  pageNumber: number
  pageCount: number
  transactionId: string | null
  entries: PushedEntry[]
  senderPublicKey: string
  senderNonce: string
}

const wholeNumber = (value: unknown, min: number, max: number) => (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null)

// A page the other facility pushed to our data push address.
export function readPushedPage(body: unknown): PushedPage | { problem: string } {
  const root = record(body)
  const pageCount = wholeNumber(root.pageCount, 1, MAX_PAGES)
  const pageNumber = pageCount ? wholeNumber(root.pageNumber, 1, pageCount) : null
  if (!pageCount || !pageNumber) return { problem: 'Invalid page number or page count' }
  const keyMaterial = record(root.keyMaterial)
  const senderPublicKey = text(record(keyMaterial.dhPublicKey).keyValue, 2000)
  const senderNonce = text(keyMaterial.nonce, 200)
  if (!senderPublicKey || !senderNonce) return { problem: 'Invalid key material' }
  const raw = list(root.entries)
  if (raw.length > MAX_ENTRIES) return { problem: 'Too many entries on one page' }
  const entries: PushedEntry[] = []
  for (const item of raw) {
    const entry = record(item)
    const content = typeof entry.content === 'string' ? entry.content.trim() : ''
    const reference = text(entry.careContextReference, 200)
    // A link instead of content (entry.link) is allowed by the specification; Clinic OS does not follow links.
    if (!content || !reference) return { problem: 'An entry has no content or care context reference' }
    entries.push({ content, checksum: text(entry.checksum, 200), careContextReference: reference })
  }
  return { pageNumber, pageCount, transactionId: text(root.transactionId, 64), entries, senderPublicKey, senderNonce }
}

// The checksum is the MD5 of the document before encryption, as hex or base64. Anything else (NHA's wrapper sends the
// literal "string") cannot be compared, so it is recorded as unknown rather than as a mismatch.
export function checksumMatches(plaintext: string, checksum: string | null): boolean | null {
  if (!checksum) return null
  const digest = createHash('md5').update(plaintext).digest()
  if (/^[0-9a-f]{32}$/i.test(checksum)) return digest.toString('hex') === checksum.toLowerCase()
  if (/^[A-Za-z0-9+/]{22}==$/.test(checksum)) return digest.toString('base64') === checksum
  return null
}

export const contentHash = (content: string) => createHash('sha256').update(content).digest('hex')
export const pushTokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

// The document types NRCeS profiles name in the Composition, by SNOMED code.
const COMPOSITION_TYPES: Record<string, RequestableHiType> = {
  '371530004': 'OPConsultation',
  '440545006': 'Prescription',
  '721981007': 'DiagnosticReport',
  '373942005': 'DischargeSummary',
  '41000179103': 'ImmunizationRecord',
  '419891008': 'HealthDocumentRecord',
}
const TITLE_TYPES: Array<[RegExp, RequestableHiType]> = [
  [/consult/i, 'OPConsultation'],
  [/prescription/i, 'Prescription'],
  [/diagnostic|lab|imaging|radiology/i, 'DiagnosticReport'],
  [/discharge/i, 'DischargeSummary'],
  [/immuni[sz]ation|vaccin/i, 'ImmunizationRecord'],
  [/wellness|vital/i, 'WellnessRecord'],
  [/invoice|bill/i, 'Invoice'],
  [/document/i, 'HealthDocumentRecord'],
]

export interface BundleSummary {
  hiType: RequestableHiType | null
  title: string | null
  recordDate: Date | null
}

// What a received document is, from its Composition. Null when the content is not a FHIR document bundle.
export function summariseBundle(bundle: unknown): BundleSummary | null {
  const root = record(bundle)
  if (root.resourceType !== 'Bundle') return null
  const composition = list(root.entry).map((entry) => record(record(entry).resource)).find((resource) => resource.resourceType === 'Composition')
  if (!composition) return { hiType: null, title: null, recordDate: abdmDate(root.timestamp) }
  const title = text(composition.title, 200)
  const codes = list(record(composition.type).coding).map((coding) => text(record(coding).code, 40))
  const byCode = codes.map((code) => (code ? COMPOSITION_TYPES[code] : undefined)).find(Boolean) ?? null
  const byTitle = title ? (TITLE_TYPES.find(([pattern]) => pattern.test(title))?.[1] ?? null) : null
  return { hiType: byCode ?? byTitle, title, recordDate: abdmDate(composition.date) ?? abdmDate(root.timestamp) }
}

// Whether every page of a transfer has arrived; pages pushed twice count once.
export const pagesComplete = (received: readonly number[], pageCount: number) => new Set(received.filter((page) => page >= 1 && page <= pageCount)).size === pageCount
