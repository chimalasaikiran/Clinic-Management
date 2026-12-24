// The ABHA screen rules the desk sees as it types (ABDM M1 screen requirements). The server applies the same rules
// again; these only stop a call that would be refused and show why.

export const AADHAAR_INVALID = 'Aadhaar Number is not valid'
export const MOBILE_INVALID = 'Please enter a valid mobile number.'
export const ALREADY_LINKED = 'This ABHA profile is already linked to HMIS Beneficiary ID.'
export const RESEND_LIMIT_MESSAGE = 'Maximum OTP resend attempts reached. Please try again after 30 mins'

export const isAadhaar = (value) => /^\d{12}$/.test(value)
export const isMobile = (value) => /^\d{10}$/.test(value)
export const isOtp = (value) => /^\d{6}$/.test(value)
export const isAbhaNumber = (value) => value.replace(/[\s-]/g, '').length === 14 && /^[\d\s-]+$/.test(value)

// Once entered, the Aadhaar number is shown masked: only the last four digits stay readable.
export const maskAadhaar = (value) => (value.length >= 4 ? `XXXX XXXX ${value.slice(-4)}` : '')

// The rules printed beside the ABHA address field, each shown met or not as the person types.
export function abhaAddressRules(local) {
  const dots = (local.match(/\./g) ?? []).length
  const underscores = (local.match(/_/g) ?? []).length
  return [
    { id: 'length', label: '8 to 18 characters', ok: local.length >= 8 && local.length <= 18 },
    { id: 'characters', label: 'Letters and digits, with at most one dot and one underscore', ok: local.length > 0 && /^[A-Za-z0-9._]*$/.test(local) && dots <= 1 && underscores <= 1 },
    { id: 'edges', label: 'Does not start or end with a dot or an underscore', ok: local.length > 0 && !/^[._]|[._]$/.test(local) },
    { id: 'start', label: 'Does not start with a digit', ok: local.length > 0 && !/^\d/.test(local) },
    { id: 'mobile', label: 'Is not a mobile number', ok: !/^\d{10}$/.test(local) },
  ]
}

export const GENDER_TEXT = { male: 'Male', female: 'Female', other: 'Other' }

const SOURCE_TEXT = {
  created: 'Created here with Aadhaar OTP',
  aadhaar_otp: 'Verified with Aadhaar OTP',
  abha_number: 'Verified with the ABHA number',
  abha_address: 'Verified with the ABHA address',
  find_mobile: 'Found by mobile number',
  scan_share: 'Shared at a Scan & Share counter',
  patient_app: 'Verified by the patient in the patient app',
}
export const sourceText = (source) => SOURCE_TEXT[source] ?? source

// The title a record would carry, from gender and age: a suggestion the desk can change. Gender "other" has none.
export function suggestedTitle(gender, dateOfBirth, today) {
  if (!gender || !dateOfBirth || gender === 'other') return ''
  const [y, m, d] = dateOfBirth.split('-').map(Number)
  const [ty, tm, td] = today.split('-').map(Number)
  const age = ty - y - (tm < m || (tm === m && td < d) ? 1 : 0)
  if (age < 1) return 'Baby'
  if (gender === 'male') return age < 18 ? 'Master' : 'Mr.'
  return 'Ms.'
}

// Registration form values filled from a verified ABHA profile. What the profile lacks stays as the form had it.
export function valuesFromProfile(values, profile, today) {
  const keep = (current, next) => next ?? current
  const gender = profile.gender ? GENDER_TEXT[profile.gender] : values.gender
  return {
    ...values,
    title: values.title || suggestedTitle(profile.gender, profile.dateOfBirth, today),
    fullName: keep(values.fullName, profile.name),
    gender,
    dob: keep(values.dob, profile.dateOfBirth),
    mobile: keep(values.mobile, profile.mobile),
    email: keep(values.email, profile.email),
    house: keep(values.house, profile.addressLine),
    city: keep(values.city, profile.district),
    state: keep(values.state, profile.state),
    pin: keep(values.pin, profile.pinCode),
    abha: profile.abhaNumber ?? '',
  }
}

// The read-only fields of a form filled from an ABHA: name, date of birth and gender, when the ABHA holds them.
export function lockedFields(profile) {
  if (!profile) return {}
  return { fullName: Boolean(profile.name), dob: Boolean(profile.dateOfBirth), gender: Boolean(profile.gender) }
}
