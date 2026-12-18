// The part of the dashboard address that names the signed-in person's role, e.g. /dashboard/doctor.
// It only labels the page: what the dashboard shows still comes from permissions.
const DEFAULT_ROLE_ADDRESSES = {
  'Super Admin': 'owner',
  'Branch Manager': 'branch-manager',
  'Front Desk & Reception': 'reception',
  Clinician: 'doctor',
  Nurse: 'nurse',
  Pharmacist: 'pharmacist',
  'Accountant / Billing': 'accounts',
  'HR & Compliance Officer': 'hr',
  'Growth & Marketing': 'growth',
}

const OWNER_ROLE = 'Super Admin'

function slugify(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

// A person can hold several roles; the owner role names the address when held, otherwise the first role.
export function roleAddress(roles = []) {
  const role = roles.find((entry) => entry.name === OWNER_ROLE) ?? roles[0]
  if (!role) return 'home'
  return DEFAULT_ROLE_ADDRESSES[role.name] ?? (slugify(role.name) || 'home')
}
