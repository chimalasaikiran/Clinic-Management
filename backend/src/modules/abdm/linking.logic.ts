import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'
import type { HiType } from './fhir'

// Rules for linking care contexts to ABHA addresses (M2) that need no database. Payload shapes are from ABDM's HIE-CM
// v3 Postman collection (hiecm-m2) and NHA's ABDM-wrapper, as summarised in docs/abdm-nhcx-spec-notes.md.

// ─── Outbound shapes ────────────────────────────────────────────────────────

export interface LinkableContext {
  reference: string
  display: string
  hiTypes: readonly HiType[]
}

export interface PatientGroup {
  referenceNumber: string
  display: string
  careContexts: Array<{ referenceNumber: string; display: string }>
  hiType: HiType
  count: number
}

// ABDM lists care contexts by record type: one entry per type, holding every care context that has records of it, and
// `count` must equal the number listed (ABDM-1037 otherwise). A visit with a prescription appears under OPConsultation
// and under Prescription.
export function patientGroups(patient: { reference: string; display: string }, contexts: readonly LinkableContext[]): PatientGroup[] {
  const byType = new Map<HiType, Array<{ referenceNumber: string; display: string }>>()
  for (const context of contexts) {
    for (const type of context.hiTypes) {
      const list = byType.get(type) ?? []
      list.push({ referenceNumber: context.reference, display: context.display })
      byType.set(type, list)
    }
  }
  return [...byType].map(([hiType, careContexts]) => ({ referenceNumber: patient.reference, display: patient.display, careContexts, hiType, count: careContexts.length }))
}

export type AbdmGender = 'M' | 'F' | 'O'
export const abdmGender = (gender: 'male' | 'female' | 'other'): AbdmGender => (gender === 'male' ? 'M' : gender === 'female' ? 'F' : 'O')

// The 14 ABHA digits, as the generate-token example sends them: a number with no separators.
export function abhaNumberValue(abhaNumber: string | null): number | undefined {
  const digits = abhaNumber?.replace(/\D/g, '') ?? ''
  return digits.length === 14 ? Number(digits) : undefined
}

// ─── Link tokens ────────────────────────────────────────────────────────────

// ABDM documents six months. When the token is a JWT with an expiry, that expiry is used instead.
export const LINK_TOKEN_DAYS = 180
// A token this close to expiry is renewed rather than used.
export const LINK_TOKEN_MARGIN_MS = 24 * 60 * 60_000

export function linkTokenExpiry(token: string, issuedAt: Date): Date {
  const fallback = new Date(issuedAt.getTime() + LINK_TOKEN_DAYS * 24 * 60 * 60_000)
  const payload = token.split('.')[1]
  if (!payload) return fallback
  try {
    const exp = Number((JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown }).exp)
    return Number.isFinite(exp) && exp > issuedAt.getTime() / 1000 ? new Date(exp * 1000) : fallback
  } catch {
    return fallback
  }
}

// ─── Inbound shapes ─────────────────────────────────────────────────────────

const text = (value: unknown, max = 200) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)

export interface TokenAnswer {
  abhaAddress: string | null
  linkToken: string | null
}

export function readTokenAnswer(body: unknown): TokenAnswer {
  const record = (body ?? {}) as Record<string, unknown>
  return { abhaAddress: text(record.abhaAddress, 100), linkToken: typeof record.linkToken === 'string' && record.linkToken ? record.linkToken : null }
}

export interface DiscoverRequest {
  transactionId: string | null
  abhaAddress: string | null
  name: string | null
  gender: string | null
  yearOfBirth: number | null
  mobile: string | null
  mrn: string | null
}

function identifiers(list: unknown): Array<{ type: string; value: string }> {
  if (!Array.isArray(list)) return []
  return list.flatMap((entry) => {
    const type = text((entry as { type?: unknown })?.type, 40)
    const value = text((entry as { value?: unknown })?.value, 100)
    return type && value ? [{ type: type.toUpperCase(), value }] : []
  })
}

// Indian mobile numbers arrive with or without +91, 91 or 0 in front, and with separators.
export function tenDigits(value: string | null): string | null {
  const digits = value?.replace(/\D/g, '') ?? ''
  return digits.length >= 10 && /^[6-9]/.test(digits.slice(-10)) ? digits.slice(-10) : null
}

export function readDiscover(body: unknown): DiscoverRequest {
  const record = (body ?? {}) as Record<string, unknown>
  const patient = (record.patient ?? {}) as Record<string, unknown>
  const verified = identifiers(patient.verifiedIdentifiers)
  const unverified = identifiers(patient.unverifiedIdentifiers)
  const year = Number(patient.yearOfBirth)
  return {
    transactionId: text(record.transactionId, 64),
    abhaAddress: text(patient.id, 100),
    name: text(patient.name, 200),
    gender: text(patient.gender, 1)?.toUpperCase() ?? null,
    yearOfBirth: Number.isInteger(year) && year > 1850 && year < 2200 ? year : null,
    // Only a verified mobile is matched on: an unverified one proves nothing about who is asking.
    mobile: tenDigits(verified.find((entry) => entry.type === 'MOBILE')?.value ?? null),
    mrn: [...verified, ...unverified].find((entry) => entry.type === 'MR')?.value ?? null,
  }
}

export interface InitRequest {
  transactionId: string | null
  abhaAddress: string | null
  // Care context references the patient chose, across every patient entry.
  references: string[]
}

export function readInit(body: unknown): InitRequest {
  const record = (body ?? {}) as Record<string, unknown>
  const patients = Array.isArray(record.patient) ? record.patient : record.patient ? [record.patient] : []
  const references = new Set<string>()
  for (const entry of patients) {
    const contexts = (entry as { careContexts?: unknown })?.careContexts
    if (!Array.isArray(contexts)) continue
    for (const context of contexts) {
      const reference = text((context as { referenceNumber?: unknown })?.referenceNumber, 64)
      if (reference) references.add(reference)
    }
  }
  return { transactionId: text(record.transactionId, 64), abhaAddress: text(record.abhaAddress, 100), references: [...references] }
}

export function readConfirm(body: unknown): { linkReference: string | null; token: string | null } {
  const confirmation = ((body ?? {}) as { confirmation?: Record<string, unknown> }).confirmation ?? {}
  return { linkReference: text(confirmation.linkRefNumber, 64), token: text(confirmation.token, 20) }
}

// ─── Matching a discovery to a patient ──────────────────────────────────────

export interface Candidate {
  id: string
  mrn: string
  fullName: string
  gender: 'male' | 'female' | 'other'
  dateOfBirth: Date
  mobile: string
  altMobile: string | null
}

export const normaliseName = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    // Initials are dropped: "A. Sharma" says too little to tell two people apart.
    .filter((part) => part.length > 1)

// Names are written differently across systems: initials, a middle name present or not, the order of parts. Two names
// match when they are equal once normalised, or share the first and last parts.
export function namesMatch(a: string, b: string): boolean {
  const x = normaliseName(a)
  const y = normaliseName(b)
  if (!x.length || !y.length) return false
  if (x.join(' ') === y.join(' ')) return true
  return x.length > 1 && y.length > 1 && x[0] === y[0] && x[x.length - 1] === y[y.length - 1]
}

// USER_INIT_LINK_606: a year of birth within five years either side of the one sent.
export const YEAR_TOLERANCE = 5

export type MatchedBy = 'MOBILE' | 'MR'

// Finds the one patient a discovery describes. The mobile (or the clinic's record number) finds candidates; name,
// gender and year of birth must then agree. More than one survivor is treated as no match: offering one family
// member's visits to another is worse than offering nothing.
export function matchDiscovery(request: DiscoverRequest, candidates: readonly Candidate[]): { patient: Candidate; matchedBy: MatchedBy[] } | null {
  if (!request.name || !request.gender || !request.yearOfBirth) return null
  const survivors = candidates.flatMap((candidate) => {
    const matchedBy: MatchedBy[] = []
    if (request.mobile && (candidate.mobile === request.mobile || candidate.altMobile === request.mobile)) matchedBy.push('MOBILE')
    if (request.mrn && candidate.mrn.toUpperCase() === request.mrn.toUpperCase()) matchedBy.push('MR')
    if (!matchedBy.length) return []
    if (abdmGender(candidate.gender) !== request.gender) return []
    if (Math.abs(candidate.dateOfBirth.getUTCFullYear() - request.yearOfBirth!) > YEAR_TOLERANCE) return []
    if (!namesMatch(candidate.fullName, request.name!)) return []
    return [{ patient: candidate, matchedBy }]
  })
  return survivors.length === 1 ? survivors[0]! : null
}

// ─── The linking code ───────────────────────────────────────────────────────

export const OTP_MINUTES = 10
export const OTP_MAX_ATTEMPTS = 3
export const OTP_MAX_SENDS = 3

export const newOtp = () => String(randomInt(0, 1_000_000)).padStart(6, '0')

// Keyed with ABDM_SECRET_KEY and bound to the link reference, so a stored hash is useless without the key and cannot
// be replayed against another request.
export const otpHash = (key: Buffer, linkReference: string, code: string) => createHmac('sha256', key).update(`${linkReference}:${code}`).digest('hex')

export function otpMatches(key: Buffer, linkReference: string, code: string, stored: string): boolean {
  if (!/^\d{4,8}$/.test(code)) return false
  const given = Buffer.from(otpHash(key, linkReference, code), 'hex')
  const expected = Buffer.from(stored, 'hex')
  return given.length === expected.length && timingSafeEqual(given, expected)
}
