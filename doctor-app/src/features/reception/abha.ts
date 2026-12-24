import type { Gender } from '@/features/reception/desk';

/**
 * ABHA at the reception desk (backend/src/modules/abha). The screen rules match the admin panel's: they stop a call
 * that would be refused and say why; the server applies the same rules again.
 */

export type AbhaGender = Gender;

export type AbhaProfile = {
  abhaNumber: string | null;
  abhaAddress: string | null;
  addresses: string[];
  name: string | null;
  gender: AbhaGender | null;
  dateOfBirth: string | null;
  yearOfBirth: number | null;
  mobile: string | null;
  email: string | null;
  addressLine: string | null;
  district: string | null;
  state: string | null;
  pinCode: string | null;
  photo: string | null;
  kycVerified: boolean | null;
  status: string | null;
};

export type AbhaStep =
  | 'starting'
  | 'otp_sent'
  | 'mobile_otp_sent'
  | 'update_otp_sent'
  | 'choose_method'
  | 'choose_account'
  | 'not_found'
  | 'no_abha'
  | 'no_method'
  | 'address'
  | 'verified'
  | 'completed'
  | 'replaced'
  | 'failed';

export type AbhaKind = 'create_aadhaar' | 'login_aadhaar' | 'login_abha_number' | 'login_abha_address' | 'find_mobile';

type RecordSummary = { id: string; mrn: string; fullName: string; gender: AbhaGender; dateOfBirth: string; mobile: string };

export type AbhaFlow = {
  id: string;
  kind: AbhaKind;
  step: AbhaStep;
  expiresAt: string;
  message: string | null;
  maskedMobile: string | null;
  otp: { sends: number; resendsLeft: number; resendAvailableAt: string | null } | null;
  enrolMobileLast4: string | null;
  methods: ('aadhaar' | 'abdm')[];
  accounts: { abhaNumber: string | null; abhaAddress: string | null; name: string | null; status: string | null; index: number; gender: AbhaGender | null; kycVerified: boolean | null }[];
  isNew: boolean | null;
  profile: AbhaProfile | null;
  mobileUpdate: { last4: string; verified: boolean } | null;
  patient: RecordSummary | null;
  linkedTo: RecordSummary | null;
  matches: RecordSummary[];
};

export type AbhaConsent = {
  terms: string;
  declarations: { id: string; text: string; required: boolean }[];
  workerConfirmation: string;
  beneficiaryConfirmation: string;
  worker: string;
};

export type ConsentAnswer = {
  agreedToTerms: boolean;
  declarations: Record<string, boolean>;
  workerConfirmed: boolean;
  beneficiaryConfirmed: boolean;
  language: string;
  beneficiaryName: string;
};

export type AbhaLink = {
  id: string;
  abhaNumber: string;
  abhaAddress: string | null;
  addresses: string[];
  kycVerified: boolean | null;
  source: string;
  linkedAt: string;
  unlinkedAt: string | null;
  unlinkReason: string | null;
  linkedBy: { fullName: string } | null;
  unlinkedBy: { fullName: string } | null;
};

export type PatientAbha = {
  patientId: string;
  current: AbhaLink | null;
  unverifiedNumber: string | null;
  history: AbhaLink[];
  consents: { id: string; workerName: string; agreedAt: string }[];
};

export type ShareStatus = 'waiting' | 'held' | 'closed';

export type Share = {
  id: string;
  tokenNumber: string;
  status: ShareStatus;
  outcome: 'registered' | 'matched' | 'address_added' | 'held' | 'repeat';
  heldReason: string | null;
  abhaAddress: string;
  abhaNumber: string | null;
  createdAt: string;
  counter: { id: string; counterId: string; name: string };
  branch: { id: string; name: string };
  patient: { id: string; mrn: string; fullName: string } | null;
};

export type ShareDetail = Share & { profile: AbhaProfile | null; missing: string[] };

export const AADHAAR_INVALID = 'Aadhaar Number is not valid';
export const MOBILE_INVALID = 'Please enter a valid mobile number.';
export const ALREADY_LINKED = 'This ABHA profile is already linked to HMIS Beneficiary ID.';
export const RESEND_LIMIT_MESSAGE = 'Maximum OTP resend attempts reached. Please try again after 30 mins';
/** Errors after which the journey cannot go on and has to start again. */
export const CLOSED_CODES = ['ABHA_FLOW_CLOSED', 'ABHA_FLOW_EXPIRED', 'ABHA_FLOW_CHANGED'];

export const digits = (value: string) => value.replace(/\D/g, '');
export const isAadhaar = (value: string) => /^\d{12}$/.test(value);
export const isMobile = (value: string) => /^\d{10}$/.test(value);
export const isOtp = (value: string) => /^\d{6}$/.test(value);
export const isAbhaNumber = (value: string) => value.replace(/[\s-]/g, '').length === 14 && /^[\d\s-]+$/.test(value);
export const isAbhaAddress = (value: string) => /^[A-Za-z0-9._]{1,40}@[a-z]{2,10}$/.test(value.trim());

/** Once entered, the Aadhaar number is shown masked: only the last four digits stay readable. */
export const maskAadhaar = (value: string) => (value.length >= 4 ? `XXXX XXXX ${value.slice(-4)}` : '');

/** The rules shown beside the ABHA address field, each met or not as the person types. */
export function abhaAddressRules(local: string) {
  const dots = (local.match(/\./g) ?? []).length;
  const underscores = (local.match(/_/g) ?? []).length;
  return [
    { id: 'length', label: '8 to 18 characters', ok: local.length >= 8 && local.length <= 18 },
    { id: 'characters', label: 'Letters and digits, with at most one dot and one underscore', ok: local.length > 0 && /^[A-Za-z0-9._]*$/.test(local) && dots <= 1 && underscores <= 1 },
    { id: 'edges', label: 'Does not start or end with a dot or an underscore', ok: local.length > 0 && !/^[._]|[._]$/.test(local) },
    { id: 'start', label: 'Does not start with a digit', ok: local.length > 0 && !/^\d/.test(local) },
    { id: 'mobile', label: 'Is not a mobile number', ok: !/^\d{10}$/.test(local) },
  ];
}

export const GENDER_TEXT: Record<AbhaGender, string> = { male: 'Male', female: 'Female', other: 'Other' };

const SOURCE_TEXT: Record<string, string> = {
  created: 'Created here with Aadhaar OTP',
  aadhaar_otp: 'Verified with Aadhaar OTP',
  abha_number: 'Verified with the ABHA number',
  abha_address: 'Verified with the ABHA address',
  find_mobile: 'Found by mobile number',
  scan_share: 'Shared at a Scan & Share counter',
  patient_app: 'Verified by the patient in the patient app',
};
export const sourceText = (source: string) => SOURCE_TEXT[source] ?? source;

export const METHOD_TEXT = { aadhaar: 'OTP to the Aadhaar-linked mobile', abdm: 'OTP to the ABHA-linked mobile' } as const;

/** YYYY-MM-DD → DD/MM/YYYY, the way the registration form takes a date. */
export const isoToForm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

export const shortDate = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
export const when = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });

export const birthText = (profile: Pick<AbhaProfile, 'dateOfBirth' | 'yearOfBirth'>) =>
  profile.dateOfBirth ? shortDate(profile.dateOfBirth) : profile.yearOfBirth ? `Year ${profile.yearOfBirth} (day and month not given)` : '—';

/** The title a record would carry, from gender and age: a suggestion the desk can change. Gender "other" has none. */
export function suggestedTitle(gender: AbhaGender | null, dateOfBirth: string | null, today: string) {
  if (!gender || !dateOfBirth || gender === 'other') return '';
  const [y, m, d] = dateOfBirth.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number];
  const age = ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
  if (age < 1) return 'Baby';
  if (gender === 'male') return age < 18 ? 'Master' : 'Mr.';
  return 'Ms.';
}

/** Where a verified ABHA or a held share is registered, in place of the plain registration. */
export const registerPath = (source: { flowId?: string; shareId?: string }) =>
  source.flowId ? `/v1/abha/flows/${source.flowId}/register` : source.shareId ? `/v1/abdm/shares/${source.shareId}/register` : '/v1/patients';
