import { useResource } from '@/hooks/useResource';

/** ABHA in the patient app (backend: /v1/patient/abha). The patient verifies an ABHA they already have. */

export type AbhaOnRecord = {
  abhaNumber: string;
  abhaAddress: string | null;
  kycVerified: boolean | null;
  source: string;
  linkedAt: string;
};

export type AbhaRecord = { orgId: string; clinic: string; fullName: string; mrn: string; abha: AbhaOnRecord | null };

export type AbhaJourney = {
  id: string;
  kind: 'login_abha_number' | 'login_abha_address' | 'find_mobile';
  step: string;
  expiresAt: string;
  message: string | null;
  maskedMobile: string | null;
  otp: { sends: number; resendsLeft: number; resendAvailableAt: string | null } | null;
  methods: ('aadhaar' | 'abdm')[];
  accounts: { abhaNumber: string | null; abhaAddress: string | null; name: string | null; index: number }[];
  profile: {
    abhaNumber: string | null;
    abhaAddress: string | null;
    name: string | null;
    gender: 'male' | 'female' | 'other' | null;
    dateOfBirth: string | null;
    yearOfBirth: number | null;
    mobile: string | null;
    kycVerified: boolean | null;
  } | null;
  linked: 'this_record' | 'another_record' | null;
};

export const RESEND_LIMIT_MESSAGE = 'Maximum OTP resend attempts reached. Please try again after 30 mins';
export const digits = (value: string) => value.replace(/\D/g, '');
export const isAbhaNumber = (value: string) => value.replace(/[\s-]/g, '').length === 14 && /^[\d\s-]+$/.test(value);
export const isAbhaAddress = (value: string) => /^[A-Za-z0-9._]{1,40}@[a-z]{2,10}$/.test(value.trim());

/** The account's clinic records with the ABHA verified on each. */
export const useAbhaRecords = () => useResource<AbhaRecord[]>('/v1/patient/abha');

/** One line for profile screens: the first verified ABHA number, or null. */
export const firstAbha = (records: AbhaRecord[] | null) => records?.find((record) => record.abha)?.abha ?? null;

/** Records sent out under one ABDM consent the patient approved in their ABHA app. */
export type SharedConsent = {
  id: string;
  status: 'granted' | 'revoked' | 'expired' | 'denied';
  hiTypes: string[];
  dateFrom: string;
  dateTo: string;
  eraseAt: string;
  purposeText: string | null;
  hiuName: string | null;
  requesterName: string | null;
  grantedAt: string;
  endedAt: string | null;
  sent: { hiType: string; status: 'delivered' | 'errored'; sentAt: string; visitDate: string | null }[];
};

/** Records the clinic asked other facilities for; the patient approves or denies in their ABHA app. */
export type RecordRequest = {
  id: string;
  branch: string | null;
  requesterName: string;
  hiTypes: string[];
  dateFrom: string;
  dateTo: string;
  eraseAt: string;
  status: 'requested' | 'awaiting_patient' | 'granted' | 'denied' | 'revoked' | 'expired' | 'failed';
  createdAt: string;
  decidedAt: string | null;
  facilities: { id: string; hipName: string | null; status: 'fetching' | 'granted' | 'revoked' | 'expired' | 'failed'; hiTypes: string[]; eraseAt: string | null; records: number }[];
};

export type ClinicSharing = { orgId: string; clinic: string; shared: SharedConsent[]; requested: RecordRequest[] };

/** For each clinic record: who was given the patient's records through ABDM, and what the clinic asked for. */
export const useRecordSharing = () => useResource<ClinicSharing[]>('/v1/patient/abha/sharing');

/** ABDM's health information types, as the patient reads them. */
export const HI_TYPE_LABEL: Record<string, string> = {
  OPConsultation: 'Consultation notes',
  Prescription: 'Prescriptions',
  DiagnosticReport: 'Lab and scan reports',
  DischargeSummary: 'Discharge summaries',
  ImmunizationRecord: 'Vaccinations',
  HealthDocumentRecord: 'Health documents',
  WellnessRecord: 'Vitals',
  Invoice: 'Bills',
};
