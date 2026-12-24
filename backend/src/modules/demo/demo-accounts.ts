import { OWNER_ROLE_NAME } from '../roles/role-templates'

// Test accounts, one per default role, in a clinic of their own. Their passwords are public on purpose (the sign-in
// page lists them); the reserved .example domain (RFC 2606) means no one can receive their mail either, so an
// account cannot be taken over through a password reset.
export const DEMO_EMAIL_DOMAIN = 'demo.clinicos.example'

export const DEMO_CLINIC = {
  displayName: 'ClinicOS Demo Clinic',
  facilityType: 'Multi-specialty Clinic',
  location: 'Demo Main Branch',
  city: 'Hyderabad',
  state: 'Telangana',
}

export interface DemoAccount {
  email: string
  fullName: string
  // Name of the role template the account holds.
  role: string
  // Role name plus 1234, easy to type while testing.
  password: string
  summary: string
}

const account = (localPart: string, passwordKey: string, fullName: string, role: string, summary: string): DemoAccount => ({
  email: `${localPart}@${DEMO_EMAIL_DOMAIN}`,
  fullName,
  role,
  password: `${passwordKey}1234`,
  summary,
})

export const DEMO_ACCOUNTS: DemoAccount[] = [
  account('owner', 'owner', 'Demo Owner', OWNER_ROLE_NAME, 'Everything: all branches, finance, settings and roles.'),
  account('branch.manager', 'manager', 'Demo Branch Manager', 'Branch Manager', 'Branch operations, schedules, staff and bookings.'),
  account('reception', 'reception', 'Demo Receptionist', 'Front Desk & Reception', 'Registers patients and manages appointments and the queue.'),
  account('doctor', 'doctor', 'Demo Doctor', 'Clinician', 'Own patients, consultations, prescriptions and orders.'),
  account('nurse', 'nurse', 'Demo Nurse', 'Nurse', 'Vitals and preparing checked-in patients.'),
  account('pharmacist', 'pharmacist', 'Demo Pharmacist', 'Pharmacist', 'Dispensing and pharmacy stock.'),
  account('accounts', 'accounts', 'Demo Accountant', 'Accountant / Billing', 'Invoices, payments, settlements and insurance claims.'),
  account('hr', 'hr', 'Demo HR Officer', 'HR & Compliance Officer', 'Staff records, user accounts, attendance and leave.'),
  account('growth', 'growth', 'Demo Growth Manager', 'Growth & Marketing', 'Leads, campaigns, content and reviews; no patient records.'),
]

// The clinician account also gets a practitioner profile so it can be booked and sees its own day.
export const DEMO_PRACTITIONER = {
  email: `doctor@${DEMO_EMAIL_DOMAIN}`,
  displayName: 'Dr. Demo Doctor',
  specialty: 'General Medicine',
  department: 'General Medicine',
  slotMinutes: 15,
  // Monday to Saturday, 09:00 to 17:00.
  weekdays: [1, 2, 3, 4, 5, 6],
  startMinute: 9 * 60,
  endMinute: 17 * 60,
}

export const isDemoEmail = (email: string) => email.toLowerCase().endsWith(`@${DEMO_EMAIL_DOMAIN}`)
