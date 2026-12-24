// ABHA (ABDM M1) rules that need no database. Source: the ABDM M1 milestone bundle (docs.abdm.gov.in/skills/abdm-m1,
// catalogue 2026.09.16): screen requirements per functionality and the NHA test cases they come from.

// ─── Identifiers ─────────────────────────────────────────────────────────────

// The Aadhaar field takes 12 digits and nothing else (CRT_ABHA_104). No checksum is applied: Clinic OS does not validate
// more strictly than ABDM does.
export const isAadhaar = (value: string) => /^\d{12}$/.test(value)
// Ten digits and nothing else (VRFY_ABHA_301).
export const isMobile = (value: string) => /^\d{10}$/.test(value)
export const isOtp = (value: string) => /^\d{6}$/.test(value)

// An ABHA number is 14 digits, sent and stored with its dashes: 91-1234-5678-9012.
export function formatAbhaNumber(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const digits = value.replace(/\D/g, '')
  if (digits.length !== 14) return null
  return `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 10)}-${digits.slice(10)}`
}

export const AADHAAR_INVALID = 'Aadhaar Number is not valid'
export const MOBILE_INVALID = 'Please enter a valid mobile number.'

// The rules printed beside the ABHA address field (CRT_ABHA_112, and ABDM's address policy). The person types the part
// before the suffix; ABDM adds @sbx or @abdm. Each rule is shown green or red as they type.
export function abhaAddressRules(local: string) {
  const dots = (local.match(/\./g) ?? []).length
  const underscores = (local.match(/_/g) ?? []).length
  return [
    { id: 'length', label: '8 to 18 characters', ok: local.length >= 8 && local.length <= 18 },
    { id: 'characters', label: 'Letters and digits, with at most one dot and one underscore', ok: /^[A-Za-z0-9._]*$/.test(local) && dots <= 1 && underscores <= 1 && local.length > 0 },
    { id: 'edges', label: 'Does not start or end with a dot or an underscore', ok: local.length > 0 && !/^[._]|[._]$/.test(local) },
    { id: 'start', label: 'Does not start with a digit', ok: local.length > 0 && !/^\d/.test(local) },
    { id: 'mobile', label: 'Is not a mobile number', ok: !/^\d{10}$/.test(local) },
  ]
}
export const isAbhaAddressLocal = (local: string) => abhaAddressRules(local).every((rule) => rule.ok)

// ─── Consent (CRT_ABHA_102) ──────────────────────────────────────────────────

export const ENROLMENT_CONSENT = { code: 'abha-enrollment', version: '1.4' } as const

// Shown word for word before the Aadhaar number leaves Clinic OS (hiecm.concept.m1-abha-consent).
export const ENROLMENT_TERMS =
  'I, hereby declare that I am voluntarily sharing my Aadhaar number and demographic information issued by UIDAI, with National Health Authority (NHA) for the sole purpose of creation of ABHA number. I understand that my ABHA number can be used and shared for purposes as may be notified by ABDM from time to time including provision of healthcare services. Further, I am aware that my personal identifiable information (Name, Address, Age, Date of Birth, Gender and Photograph) may be made available to the entities working in the National Digital Health Ecosystem (NDHE) which inter alia includes stakeholders and entities such as healthcare professionals (e.g. doctors), facilities (e.g. hospitals, laboratories) and data fiduciaries (e.g. health programmes), which are registered with or linked to the Ayushman Bharat Digital Mission (ABDM), and various processes there under. I authorize NHA to use my Aadhaar number for performing Aadhaar based authentication with UIDAI as per the provisions of the Aadhaar (Targeted Delivery of Financial and other Subsidies, Benefits and Services) Act, 2016 for the aforesaid purpose. I understand that UIDAI will share my e-KYC details, or response of “Yes” with NHA upon successful authentication. I have been duly informed about the option of using other IDs apart from Aadhaar; however, I consciously choose to use Aadhaar number for the purpose of availing benefits across the NDHE. I am aware that my personal identifiable information excluding Aadhaar number / VID number can be used and shared for purposes as mentioned above. I reserve the right to revoke the given consent at any point of time as per provisions of Aadhaar Act and Regulations.'

// The facility's consent language: five declarations, each with its own checkbox. Clinic OS is a private entity, so the
// word "government" is removed, as the requirement says. The second declaration (creation with a document other than
// Aadhaar) stays unticked in an Aadhaar flow; Clinic OS does not offer creation by driving licence.
export const ENROLMENT_DECLARATIONS = [
  { id: 'aadhaar', required: true, text: 'I am voluntarily sharing my Aadhaar Number / Virtual ID issued by the Unique Identification Authority of India (“UIDAI”), and my demographic information for the purpose of creating an Ayushman Bharat Health Account number (“ABHA number”) and Ayushman Bharat Health Account address (“ABHA Address”). I authorize NHA to use my Aadhaar number / Virtual ID for performing Aadhaar based authentication with UIDAI as per the provisions of the Aadhaar (Targeted Delivery of Financial and other Subsidies, Benefits and Services) Act, 2016 for the aforesaid purpose. I understand that UIDAI will share my e-KYC details, or response of “Yes” with NHA upon successful authentication.' },
  { id: 'other_document', required: false, text: 'I intend to create Ayushman Bharat Health Account Number (“ABHA number”) and Ayushman Bharat Health Account address (“ABHA Address”) using document other than Aadhaar.' },
  { id: 'linking', required: true, text: 'I consent to usage of my ABHA address and ABHA number for linking of my legacy (past) health records and those which will be generated during this encounter.' },
  { id: 'sharing', required: true, text: 'I authorize the sharing of all my health records with healthcare provider(s) for the purpose of providing healthcare services to me during this encounter.' },
  { id: 'anonymisation', required: true, text: 'I consent to the anonymization and subsequent use of my health records for public health purposes.' },
] as const

export const workerConfirmation = (workerName: string) =>
  `I, ${workerName}, confirm that I have duly informed and explained the beneficiary of the contents of consent for aforementioned purposes.`
export const beneficiaryConfirmation = (beneficiaryName: string) =>
  `I, ${beneficiaryName}, have been explained about the consent as stated above and hereby provide my consent for the aforementioned purposes.`

export interface ConsentAnswer {
  agreedToTerms: boolean
  declarations: Record<string, boolean>
  workerConfirmed: boolean
  beneficiaryConfirmed: boolean
}

// Nothing is sent until the terms are agreed and every required declaration and both confirmations are in. The
// document-other-than-Aadhaar declaration must stay unticked in an Aadhaar flow.
export function consentProblem(answer: ConsentAnswer): string | null {
  if (!answer.agreedToTerms) return 'The patient must agree to the terms and conditions before the Aadhaar number is sent.'
  for (const declaration of ENROLMENT_DECLARATIONS) {
    const ticked = answer.declarations[declaration.id] === true
    if (declaration.required && !ticked) return 'Every declaration except the one about another document must be ticked.'
    if (!declaration.required && ticked) return 'Creation with a document other than Aadhaar is not offered here. Untick that declaration to continue with Aadhaar.'
  }
  if (!answer.workerConfirmed || !answer.beneficiaryConfirmed) return 'Both confirmations are needed: yours, and the patient’s.'
  return null
}

// ─── OTP sends (shared rule for every OTP screen in M1) ───────────────────────

export const RESEND_WAIT_SECONDS = 60
export const MAX_RESENDS = 2
export const RESEND_LIMIT_MESSAGE = 'Maximum OTP resend attempts reached. Please try again after 30 mins'

export interface OtpCounters {
  otpSends: number
  resends: number
  lastOtpAt: Date | null
}

// Resend stays disabled for 60 seconds after each send, and at most two resends are allowed; a third does not call
// ABDM (CRT_ABHA_106, VRFY_ABHA_405). Only Resend counts toward the limit.
export function resendGate(counters: OtpCounters, now = new Date()): { ok: true } | { ok: false; code: 'OTP_RESEND_WAIT' | 'OTP_RESEND_LIMIT'; message: string; retryAfterSeconds?: number } {
  if (counters.resends >= MAX_RESENDS) return { ok: false, code: 'OTP_RESEND_LIMIT', message: RESEND_LIMIT_MESSAGE }
  if (counters.lastOtpAt) {
    const waited = (now.getTime() - counters.lastOtpAt.getTime()) / 1000
    if (waited < RESEND_WAIT_SECONDS) {
      const retryAfterSeconds = Math.ceil(RESEND_WAIT_SECONDS - waited)
      return { ok: false, code: 'OTP_RESEND_WAIT', message: `You can resend the OTP in ${retryAfterSeconds} seconds.`, retryAfterSeconds }
    }
  }
  return { ok: true }
}

// The OTP screen names where the OTP went with the masked mobile ABDM put in its message ("OTP sent to Aadhaar
// registered mobile number ending with ******1234"), never a number Clinic OS typed (CRT_ABHA_105, VRFY_ABHA_403).
export function maskedMobile(message: unknown): string | null {
  if (typeof message !== 'string') return null
  const match = /[*Xx]{2,}\s?\d{2,4}/.exec(message)
  return match ? match[0].replace(/\s/g, '') : null
}

// ─── Reading ABDM's answers ──────────────────────────────────────────────────

const text = (value: unknown, max = 200): string | null => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)
const truthy = (value: unknown): boolean | null => (value === true || value === 'true' ? true : value === false || value === 'false' ? false : null)

export function gender(value: unknown): 'male' | 'female' | 'other' | null {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : ''
  if (code === 'M' || code === 'MALE') return 'male'
  if (code === 'F' || code === 'FEMALE') return 'female'
  if (code === 'O' || code === 'OTHER' || code === 'T') return 'other'
  return null
}

const pad = (value: number) => String(value).padStart(2, '0')
function validDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return `${year}-${pad(month)}-${pad(day)}`
}

// A full date of birth, or null when ABDM gave only part of it. A missing day or month is never filled in.
export function birthDate(record: Record<string, unknown>): string | null {
  const dob = text(record.dob ?? record.dateOfBirth, 20)
  if (dob) {
    const dmy = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(dob)
    if (dmy) return validDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]))
    const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(dob)
    if (ymd) return validDate(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]))
  }
  const year = Number(record.yearOfBirth)
  const month = Number(record.monthOfBirth)
  const day = Number(record.dayOfBirth)
  return record.yearOfBirth && record.monthOfBirth && record.dayOfBirth ? validDate(year, month, day) : null
}

export interface AbhaProfile {
  abhaNumber: string | null
  abhaAddress: string | null
  addresses: string[]
  name: string | null
  gender: 'male' | 'female' | 'other' | null
  dateOfBirth: string | null
  yearOfBirth: number | null
  mobile: string | null
  email: string | null
  addressLine: string | null
  district: string | null
  state: string | null
  pinCode: string | null
  photo: string | null
  kycVerified: boolean | null
  status: string | null
}

// ABDM's profile answers are not uniform: enrolment returns ABHAProfile with firstName/lastName and phrAddress, the
// profile call returns name and preferredAbhaAddress, and the ABHA-address profile uses still other names. Every known
// spelling is read; nothing missing is invented.
export function readProfile(raw: unknown): AbhaProfile {
  const record = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const addressList = Array.isArray(record.phrAddress) ? record.phrAddress.filter((value): value is string => typeof value === 'string') : []
  const preferred = text(record.preferredAbhaAddress ?? record.abhaAddress ?? record.healthId, 100) ?? addressList[0] ?? null
  const joined = [record.firstName, record.middleName, record.lastName].map((part) => text(part, 80)).filter(Boolean).join(' ')
  const mobile = text(record.mobile ?? record.phoneNumber, 20)?.replace(/\D/g, '') ?? null
  const pin = text(record.pinCode ?? record.pincode, 10)?.replace(/\D/g, '') ?? null
  const year = Number(record.yearOfBirth)
  const address = record.address && typeof record.address === 'object' ? (record.address as Record<string, unknown>) : null
  return {
    abhaNumber: formatAbhaNumber(record.ABHANumber ?? record.abhaNumber ?? record.healthIdNumber),
    abhaAddress: preferred,
    addresses: [...new Set([preferred, ...addressList].filter((value): value is string => Boolean(value)))],
    name: text(record.name ?? record.fullName, 120) ?? (joined || null),
    gender: gender(record.gender),
    dateOfBirth: birthDate(record),
    yearOfBirth: Number.isInteger(year) && year > 1900 ? year : null,
    mobile: mobile && mobile.length >= 10 ? mobile.slice(-10) : null,
    email: text(record.email, 254),
    addressLine: text(address ? address.line : record.address, 240),
    district: text(address ? address.district : record.districtName, 80),
    state: text(address ? address.state : record.stateName, 80),
    pinCode: pin && /^\d{6}$/.test(pin) ? pin : (address && /^\d{6}$/.test(String(address.pincode ?? '')) ? String(address.pincode) : null),
    photo: text(record.profilePhoto ?? record.photo ?? record.kycPhoto, 400_000),
    kycVerified: truthy(record.kycVerified ?? (record.kycStatus ? record.kycStatus === 'VERIFIED' : null)),
    status: text(record.status ?? record.abhaStatus, 30),
  }
}

export interface AbhaAccount {
  abhaNumber: string | null
  abhaAddress: string | null
  name: string | null
  status: string | null
  // Find-by-mobile lists each ABHA with an index the OTP request names.
  index: number | null
  gender: 'male' | 'female' | 'other' | null
  kycVerified: boolean | null
  authMethods: string[]
}

function readAccount(raw: unknown): AbhaAccount {
  const record = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const index = Number(record.index)
  return {
    // Search results carry a masked number (91-XXXX-XXXX-1234): kept as shown, never parsed into digits.
    abhaNumber: formatAbhaNumber(record.ABHANumber) ?? text(record.ABHANumber, 20),
    abhaAddress: text(record.preferredAbhaAddress ?? record.abhaAddress, 100),
    name: text(record.name, 120),
    status: text(record.status, 30),
    index: Number.isInteger(index) ? index : null,
    gender: gender(record.gender),
    kycVerified: truthy(record.kycVerified),
    authMethods: Array.isArray(record.authMethods) ? record.authMethods.filter((value): value is string => typeof value === 'string') : [],
  }
}

// A verification returns an accounts array: one account continues, several need a chooser, none offers creation.
export function readAccounts(body: unknown): AbhaAccount[] {
  const accounts = (body as { accounts?: unknown } | null)?.accounts
  return Array.isArray(accounts) ? accounts.map(readAccount) : []
}

// Search by mobile answers a list with one entry per transaction, each listing the ABHAs on that mobile.
export function readMobileSearch(body: unknown): { txnId: string | null; accounts: AbhaAccount[] } {
  const entries = Array.isArray(body) ? body : body ? [body] : []
  for (const entry of entries) {
    const record = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
    const list = record.ABHA ?? record.abha ?? record.accounts
    if (Array.isArray(list)) return { txnId: text(record.txnId, 80), accounts: list.map(readAccount) }
  }
  return { txnId: null, accounts: [] }
}

// The login methods an ABHA address offers, from its search. Only these are shown (VRFY_ABHA_102); of them, Clinic OS
// supports the two OTP routes.
export type OtpSystem = 'aadhaar' | 'abdm'
export function addressMethods(body: unknown): OtpSystem[] {
  const methods = (body as { authMethods?: unknown } | null)?.authMethods
  if (!Array.isArray(methods)) return []
  const found = new Set(methods.map((method) => String(method).toUpperCase()))
  return [...(found.has('AADHAAR_OTP') ? ['aadhaar' as const] : []), ...(found.has('MOBILE_OTP') ? ['abdm' as const] : [])]
}

// enrol/byAadhaar: isNew false means the Aadhaar already holds an ABHA. That is not a stop: the journey carries on with
// the existing account (CRT_ABHA_112 to 114), never creating a second one.
export function readEnrolment(body: unknown) {
  const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const tokens = (record.tokens && typeof record.tokens === 'object' ? record.tokens : {}) as Record<string, unknown>
  return {
    txnId: text(record.txnId, 80),
    isNew: record.isNew === false || record.isNew === 'false' ? false : true,
    message: text(record.message, 300),
    token: text(tokens.token, 4000),
    refreshToken: text(tokens.refreshToken, 4000),
    expiresIn: Number(tokens.expiresIn) || null,
    profile: readProfile(record.ABHAProfile),
  }
}

// ─── Scan & Share ────────────────────────────────────────────────────────────

export interface SharedProfile {
  context: string | null
  hipId: string | null
  profile: AbhaProfile
}

// POST <bridge>/api/v3/hip/patient/share: { intent, metaData: { hipId, context, ... }, profile: { patient: {...} } }.
export function readShare(body: unknown): SharedProfile {
  const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const meta = (record.metaData && typeof record.metaData === 'object' ? record.metaData : {}) as Record<string, unknown>
  const profile = (record.profile && typeof record.profile === 'object' ? record.profile : {}) as Record<string, unknown>
  return { context: text(meta.context, 20), hipId: text(meta.hipId, 50), profile: readProfile(profile.patient) }
}

// Comparing names ignores case, spacing and punctuation: "Ravi  Kumar." is "ravi kumar".
export const nameKey = (name: string | null) => (name ?? '').toLowerCase().replace(/[^a-z\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim()

export interface MatchCandidate {
  id: string
  fullName: string
  mobile: string
  gender: string
  dateOfBirth: string
  abhaNumber: string | null
  linkedAbha: string | null
}

export type ShareMatch =
  | { kind: 'matched'; patientId: string; by: 'abha' | 'details' }
  | { kind: 'new' }
  | { kind: 'uncertain'; reason: string }

// SHARE_PATIENT_PROFILE_702: a returning patient is matched on name, mobile, gender, ABHA number and ABHA address.
// A verified ABHA link decides alone. Otherwise one record whose name, mobile and gender (and date of birth, when both
// sides have it) agree is a certain match; anything less certain is left for one choice at the desk, never guessed.
export function matchShare(profile: AbhaProfile, candidates: MatchCandidate[]): ShareMatch {
  const byLink = candidates.filter((candidate) => profile.abhaNumber && candidate.linkedAbha === profile.abhaNumber)
  if (byLink.length === 1) return { kind: 'matched', patientId: byLink[0]!.id, by: 'abha' }

  const name = nameKey(profile.name)
  const same = (candidate: MatchCandidate) =>
    nameKey(candidate.fullName) === name &&
    candidate.mobile === profile.mobile &&
    candidate.gender === profile.gender &&
    (!profile.dateOfBirth || candidate.dateOfBirth === profile.dateOfBirth)

  const typed = candidates.filter((candidate) => profile.abhaNumber && !candidate.linkedAbha && candidate.abhaNumber === profile.abhaNumber)
  if (typed.length === 1 && same(typed[0]!)) return { kind: 'matched', patientId: typed[0]!.id, by: 'abha' }
  if (typed.length) return { kind: 'uncertain', reason: 'A record already carries this ABHA number, entered by hand, but its details differ from the shared profile.' }

  // A record linked to a different ABHA is a different person, whatever else matches.
  const open = candidates.filter((candidate) => !candidate.linkedAbha)
  const exact = open.filter(same)
  if (exact.length === 1) return { kind: 'matched', patientId: exact[0]!.id, by: 'details' }
  if (exact.length > 1) return { kind: 'uncertain', reason: 'More than one record matches the shared name, mobile and gender.' }

  const near = open.filter((candidate) => nameKey(candidate.fullName) === name && candidate.mobile === profile.mobile)
  if (near.length) return { kind: 'uncertain', reason: 'A record with the same name and mobile has a different gender or date of birth.' }
  return { kind: 'new' }
}

// What a new patient record needs that a shared profile may lack. A missing value is reported, never filled in.
export function missingForRegistration(profile: AbhaProfile): string[] {
  const missing: string[] = []
  if (!profile.name) missing.push('name')
  if (!profile.gender) missing.push('gender')
  if (!profile.dateOfBirth) missing.push('full date of birth')
  if (!profile.mobile || !isMobile(profile.mobile)) missing.push('10-digit mobile number')
  if (!profile.pinCode) missing.push('PIN code')
  return missing
}

// The title a record needs, from gender and age. Records of people with gender "other" are left for the desk.
export function titleFor(genderValue: 'male' | 'female' | 'other', dateOfBirth: string, today: string): 'Mr.' | 'Ms.' | 'Master' | 'Baby' | null {
  const [y, m, d] = dateOfBirth.split('-').map(Number) as [number, number, number]
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number]
  const age = ty - y - (tm < m || (tm === m && td < d) ? 1 : 0)
  if (genderValue === 'other') return null
  if (age < 1) return 'Baby'
  if (genderValue === 'male') return age < 18 ? 'Master' : 'Mr.'
  return 'Ms.'
}

// A counter id: 1 to 20 letters and digits (scan-and-register QR guidance).
export const isCounterId = (value: string) => /^[A-Za-z0-9]{1,20}$/.test(value)
