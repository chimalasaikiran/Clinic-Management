import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pathFor, ROUTES } from '../../config/routes'
import { authState } from '../../test/auth'
import { createAbhaApi, TEST_PROFILE } from '../../test/fixtures/abhaApi'
import { ALL_PERMISSION_IDS } from '../role-management/data/roles'
import { billingFake } from '../../test/fixtures/billingFake'
import { apiPatient, createPatientsApi } from '../../test/fixtures/patientsApi'
import { renderRoute } from '../../test/renderRoute'
import { ALREADY_LINKED, RESEND_LIMIT_MESSAGE } from './abhaRules'

const fake = vi.hoisted(() => ({ patients: null }))
vi.mock('../patients/api', async (importOriginal) => {
  const actual = await importOriginal()
  const forward = (name) => new Proxy({}, { get: (_, method) => (...args) => fake.patients.api[name][method](...args) })
  return { ...actual, patientsApi: forward('patientsApi'), appointmentsApi: forward('appointmentsApi'), practitionersApi: forward('practitionersApi'), branchesApi: forward('branchesApi'), clinicalApi: forward('clinicalApi') }
})

const RECORD = apiPatient({ id: 'pt-000184', mrn: 'PT-000184', fullName: 'Test Patient', gender: 'male', mobile: '9845211029', dateOfBirth: '1990-03-07' })
const SLOW = { timeout: 20000 }
const setup = () => userEvent.setup({ delay: null })

let abha
const useAbha = (options) => {
  abha = billingFake.useAbha(createAbhaApi(options))
  return abha
}
const calls = (name) => abha.state.calls.filter(([call]) => call === name).map(([, ...args]) => args)

beforeEach(() => {
  fake.patients = createPatientsApi({ patients: [RECORD] })
  useAbha()
})

async function type(user, field, text) {
  await user.clear(field)
  await user.click(field)
  await user.paste(text)
}

async function openJourneyFromRegistration(user) {
  renderRoute(ROUTES.patientNew)
  await type(user, await screen.findByLabelText(/Full legal name/), 'Test Patient')
  await user.click(screen.getByRole('button', { name: 'Create or verify ABHA' }))
  return screen.getByRole('dialog')
}

async function giveConsent(user, drawer) {
  for (const label of ['I agree', 'Healthcare worker confirmation', 'Beneficiary confirmation']) await user.click(within(drawer).getByLabelText(label))
  for (const box of within(drawer).getAllByRole('checkbox', { name: /^I (am voluntarily|consent|authorize)/ })) await user.click(box)
}

describe('creating an ABHA during registration', () => {
  it('checks the Aadhaar number on the screen, records the consent first, and fills the form from the created ABHA', async () => {
    const user = setup()
    const drawer = await openJourneyFromRegistration(user)

    await type(user, within(drawer).getByLabelText('Aadhaar number'), '99994105705')
    await user.click(within(drawer).getByRole('button', { name: 'Continue to consent' }))
    expect(within(drawer).getByRole('alert')).toHaveTextContent('Aadhaar Number is not valid')
    expect(calls('start')).toHaveLength(0)

    await type(user, within(drawer).getByLabelText('Aadhaar number'), '999941057058')
    expect(within(drawer).getByText('XXXX XXXX 7058')).toBeInTheDocument()
    await user.click(within(drawer).getByRole('button', { name: 'Continue to consent' }))

    // The terms are shown word for word, and nothing is sent until every part of the consent is in.
    expect(await within(drawer).findByText(/for the sole purpose of creation of ABHA number/)).toBeInTheDocument()
    expect(within(drawer).getByText(/I, Siddharth Verma, confirm/)).toBeInTheDocument()
    expect(within(drawer).getByText(/I, Test Patient, have been explained/)).toBeInTheDocument()
    expect(within(drawer).getByRole('checkbox', { name: /document other than Aadhaar/ })).toBeDisabled()
    const send = within(drawer).getByRole('button', { name: 'Agree and send OTP' })
    expect(send).toBeDisabled()
    await giveConsent(user, drawer)
    await user.click(send)

    expect(await within(drawer).findByText('OTP sent to Aadhaar registered mobile number ending with ******0001')).toBeInTheDocument()
    expect(calls('start')[0][0]).toMatchObject({ kind: 'create_aadhaar', aadhaar: '999941057058', consent: { agreedToTerms: true, workerConfirmed: true, beneficiaryConfirmed: true, beneficiaryName: 'Test Patient', declarations: { aadhaar: true, other_document: false, linking: true, sharing: true, anonymisation: true } } })
    expect(within(drawer).getByRole('button', { name: /Resend OTP in \d+s/ })).toBeDisabled()

    // A wrong OTP shows ABDM's message as it came, on the same screen.
    await type(user, within(drawer).getByLabelText('Mobile number for ABHA communication'), TEST_PROFILE.mobile)
    await type(user, within(drawer).getByLabelText('OTP'), '000000')
    await user.click(within(drawer).getByRole('button', { name: 'Verify OTP' }))
    expect(await within(drawer).findByText('UIDAI Error code : 400 : Invalid Aadhaar OTP value.')).toBeInTheDocument()
    await type(user, within(drawer).getByLabelText('OTP'), '123456')
    await user.click(within(drawer).getByRole('button', { name: 'Verify OTP' }))

    // The address step: suggestions, and the rules beside the patient's own choice.
    expect(await within(drawer).findByText('ABHA number created')).toBeInTheDocument()
    expect(await within(drawer).findByLabelText('testpatient.90')).toBeInTheDocument()
    await type(user, within(drawer).getByLabelText('Or the patient’s own address'), 'taken.address')
    await user.click(within(drawer).getByRole('button', { name: 'Create address' }))
    expect(await within(drawer).findByText('ABHA address already exists.')).toBeInTheDocument()
    await user.clear(within(drawer).getByLabelText('Or the patient’s own address'))
    await user.click(within(drawer).getByLabelText('testpatient.90'))
    await user.click(within(drawer).getByRole('button', { name: 'Create address' }))

    expect(await within(drawer).findByText('testpatient.90@sbx')).toBeInTheDocument()
    expect(within(drawer).getByText('91-1111-2222-3333')).toBeInTheDocument()
    expect(within(drawer).getByRole('link', { name: /View or download the ABHA card/ })).toHaveAttribute('href', '/v1/abha/flows/flow-1/card?orgId=org-1')
    await user.click(within(drawer).getByRole('button', { name: 'Use for a new registration' }))

    // Name, date of birth and gender come from the ABHA and are read only; the rest stays editable.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByLabelText(/Full legal name/)).toHaveAttribute('readonly')
    expect(screen.getByLabelText(/Date of birth/)).toHaveValue('1990-03-07')
    expect(screen.getByLabelText(/Date of birth/)).toHaveAttribute('readonly')
    expect(screen.getByRole('radio', { name: 'Male' })).toBeDisabled()
    expect(screen.getByLabelText(/PIN code/)).toHaveValue('500081')
    expect(screen.getByLabelText(/PIN code/)).not.toHaveAttribute('readonly')
    expect(screen.getByText('Verified with ABDM')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Register and link ABHA' }))
    await waitFor(() => expect(calls('register')).toHaveLength(1), SLOW)
    expect(calls('register')[0]).toEqual(['flow-1', expect.objectContaining({ title: 'Mr.', fullName: 'Test Patient', dateOfBirth: '1990-03-07', gender: 'male', pinCode: '500081', abhaNumber: '91-1111-2222-3333' })])
    expect(fake.patients.state.calls.filter(([call]) => call === 'patients.create')).toHaveLength(0)
  })

  it('verifies a second communication mobile with its own OTP', async () => {
    const user = setup()
    const drawer = await openJourneyFromRegistration(user)
    await type(user, within(drawer).getByLabelText('Aadhaar number'), '999941057058')
    await user.click(within(drawer).getByRole('button', { name: 'Continue to consent' }))
    await within(drawer).findByText(/for the sole purpose/)
    await giveConsent(user, drawer)
    await user.click(within(drawer).getByRole('button', { name: 'Agree and send OTP' }))
    await type(user, await within(drawer).findByLabelText('Mobile number for ABHA communication'), '9811111111')
    await type(user, within(drawer).getByLabelText('OTP'), '123456')
    await user.click(within(drawer).getByRole('button', { name: 'Verify OTP' }))

    expect(await within(drawer).findByText(/ending 1111 is not the Aadhaar-linked one/)).toBeInTheDocument()
    expect(within(drawer).queryByLabelText('Mobile number for ABHA communication')).not.toBeInTheDocument()
    await type(user, within(drawer).getByLabelText('OTP'), '654321')
    await user.click(within(drawer).getByRole('button', { name: 'Verify OTP' }))
    expect(await within(drawer).findByText('ABHA number created')).toBeInTheDocument()
  })

  it('stops a third resend on the screen, without calling ABDM', async () => {
    useAbha({ resendWaitMs: 0 })
    const user = setup()
    const drawer = await openJourneyFromRegistration(user)
    await user.click(within(drawer).getByRole('radio', { name: /^Verify an ABHA number/ }))
    await type(user, within(drawer).getByLabelText('ABHA number'), '91-1111-2222-3333')
    await user.click(within(drawer).getByRole('button', { name: 'Send OTP' }))
    expect(calls('start')[0][0]).toMatchObject({ kind: 'login_abha_number', abhaNumber: '91111122223333', otpSystem: 'abdm' })

    for (const left of ['1 resend left', '0 resends left']) {
      await user.click(await within(drawer).findByRole('button', { name: 'Resend OTP' }))
      expect(await within(drawer).findByText(left)).toBeInTheDocument()
    }
    await user.click(await within(drawer).findByRole('button', { name: 'Resend OTP' }))
    expect(within(drawer).getByRole('alert')).toHaveTextContent(RESEND_LIMIT_MESSAGE)
    expect(calls('resend')).toHaveLength(2)
  })

  it('lists the ABHAs on a mobile before any OTP, and says so when there are none', async () => {
    useAbha({ accounts: [] })
    const user = setup()
    let drawer = await openJourneyFromRegistration(user)
    await user.click(within(drawer).getByRole('radio', { name: /^Find a forgotten ABHA by mobile number/ }))
    await type(user, within(drawer).getByLabelText('Mobile number'), '98765')
    await user.click(within(drawer).getByRole('button', { name: 'Search' }))
    expect(within(drawer).getByRole('alert')).toHaveTextContent('Please enter a valid mobile number.')
    await type(user, within(drawer).getByLabelText('Mobile number'), '9000000001')
    await user.click(within(drawer).getByRole('button', { name: 'Search' }))
    expect(await within(drawer).findByText(/We did not find any ABHA number linked to this mobile number/)).toBeInTheDocument()
    expect(within(drawer).getByRole('button', { name: 'Create an ABHA instead' })).toBeInTheDocument()

    useAbha()
    await user.click(within(drawer).getAllByRole('button', { name: 'Close' })[0])
    drawer = await (async () => {
      await user.click(screen.getByRole('button', { name: 'Create or verify ABHA' }))
      return screen.getByRole('dialog')
    })()
    await user.click(within(drawer).getByRole('radio', { name: /^Find a forgotten ABHA by mobile number/ }))
    await type(user, within(drawer).getByLabelText('Mobile number'), '9000000001')
    await user.click(within(drawer).getByRole('button', { name: 'Search' }))
    await user.click(await within(drawer).findByLabelText(/Test Patient/))
    expect(calls('requestOtp')).toHaveLength(0)
    await user.click(within(drawer).getByRole('button', { name: 'Send OTP' }))
    expect(await within(drawer).findByLabelText('OTP')).toBeInTheDocument()
    expect(calls('requestOtp')[0][1]).toEqual({ index: 1 })
  })

  it('opens the record that already holds the ABHA instead of registering it again', async () => {
    useAbha({ linkedTo: { id: 'pt-000184', mrn: 'PT-000184', fullName: 'Test Patient', gender: 'male', dateOfBirth: '1990-03-07', mobile: '9845211029' } })
    const user = setup()
    const drawer = await openJourneyFromRegistration(user)
    await user.click(within(drawer).getByRole('radio', { name: /^Verify an ABHA number/ }))
    await type(user, within(drawer).getByLabelText('ABHA number'), '91111122223333')
    await user.click(within(drawer).getByRole('button', { name: 'Send OTP' }))
    await type(user, await within(drawer).findByLabelText('OTP'), '123456')
    await user.click(within(drawer).getByRole('button', { name: 'Verify OTP' }))

    expect(await within(drawer).findByText(ALREADY_LINKED)).toBeInTheDocument()
    expect(within(drawer).getByRole('link', { name: 'Open PT-000184' })).toHaveAttribute('href', pathFor(ROUTES.patientHub, { patientId: 'pt-000184' }))
    expect(within(drawer).queryByRole('button', { name: 'Use for a new registration' })).not.toBeInTheDocument()
  })
})

describe('ABHA on the patient overview', () => {
  it('verifies, links, offers the mobile update and unlinks with a reason', async () => {
    const user = setup()
    renderRoute(pathFor(ROUTES.patientHub, { patientId: 'pt-000184' }))
    const card = (await screen.findByRole('heading', { name: 'ABHA (ABDM)' })).closest('section')
    expect(await within(card).findByText('No ABHA is linked to this record.')).toBeInTheDocument()

    await user.click(within(card).getByRole('button', { name: 'Create or verify ABHA' }))
    const drawer = screen.getByRole('dialog')
    await user.click(within(drawer).getByRole('radio', { name: /^Verify an ABHA number/ }))
    await type(user, within(drawer).getByLabelText('ABHA number'), '91111122223333')
    await user.click(within(drawer).getByRole('button', { name: 'Send OTP' }))
    await type(user, await within(drawer).findByLabelText('OTP'), '123456')
    await user.click(within(drawer).getByRole('button', { name: 'Verify OTP' }))

    // The record's mobile differs from the ABHA's: a Yes or No offer, then an OTP to the record's mobile.
    expect(await within(drawer).findByText('The mobile on the ABHA differs from this record’s')).toBeInTheDocument()
    await user.click(within(drawer).getByRole('button', { name: 'Yes, update' }))
    expect(calls('updateMobile')[0]).toEqual(['flow-1', '9845211029'])
    await type(user, await within(drawer).findByLabelText('OTP'), '123456')
    await user.click(within(drawer).getByRole('button', { name: 'Verify OTP' }))
    expect(await within(drawer).findByText('The ABHA’s mobile is now the one ending 1029.')).toBeInTheDocument()

    await user.click(within(drawer).getByRole('button', { name: 'Link to this record' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(calls('link')[0]).toEqual(['flow-1', 'pt-000184'])
    expect(await within(card).findByText('91-1111-2222-3333')).toBeInTheDocument()
    expect(within(card).getByText('Verified')).toBeInTheDocument()

    await user.click(within(card).getByRole('button', { name: 'Unlink' }))
    const modal = screen.getByRole('dialog')
    expect(within(modal).getByRole('button', { name: 'Unlink' })).toBeDisabled()
    await type(user, within(modal).getByLabelText(/Reason/), 'Linked to the wrong family member')
    await user.click(within(modal).getByRole('button', { name: 'Unlink' }))
    await waitFor(() => expect(calls('unlink')).toEqual([['pt-000184', 'Linked to the wrong family member']]))
    expect(await within(card).findByText('Earlier links (1)')).toBeInTheDocument()
  })
})

const VISIT = { id: 'enc-1', reference: 'ENC-000412', type: 'OPD consultation', signedAt: '2026-12-19T05:30:00.000Z' }
const SHARING = {
  links: {
    tokens: [{ id: 'tok-1', facilityId: 'IN3610000001', abhaAddress: 'test.patient1990@sbx', status: 'refused', expiresAt: null, errorCode: 'ABDM-1204', errorMessage: 'Demographic details do not match', requestedAt: '2026-12-19T05:31:00.000Z', issuedAt: null }],
    links: [
      { id: 'l-1', facilityId: 'IN3610000001', abhaAddress: 'test.patient1990@sbx', source: 'hip_initiated', status: 'linked', hiTypes: ['OPConsultation', 'Prescription'], notifyHiTypes: [], linkedAt: '2026-12-19T05:32:00.000Z', errorCode: null, errorMessage: null, createdAt: '2026-12-19T05:31:00.000Z', encounter: VISIT },
      { id: 'l-2', facilityId: 'IN3610000001', abhaAddress: 'test.patient1990@sbx', source: 'user_initiated', status: 'failed', hiTypes: ['WellnessRecord'], notifyHiTypes: [], linkedAt: null, errorCode: 'ABDM-1026', errorMessage: 'Link token expired', createdAt: '2026-12-18T05:31:00.000Z', encounter: { ...VISIT, id: 'enc-2', reference: 'ENC-000398' } },
    ],
  },
  sharing: {
    consents: [{ id: 'c-1', consentId: 'cons-1', facilityId: 'IN3610000001', status: 'granted', hiTypes: ['OPConsultation', 'DiagnosticReport'], careContexts: ['ENC-000412'], dateFrom: '2026-01-01T00:00:00.000Z', dateTo: '2026-12-31T00:00:00.000Z', eraseAt: '2027-01-31T00:00:00.000Z', purposeCode: 'CAREMGT', purposeText: 'Care Management', hiuName: 'Sandbox Test Hospital', requesterName: 'Dr Test Requester', grantedAt: '2026-12-19T06:00:00.000Z', endedAt: null }],
    disclosures: [
      { id: 'd-1', hiType: 'OPConsultation', status: 'delivered', hiuName: 'Sandbox Test Hospital', purposeCode: 'CAREMGT', createdAt: '2026-12-19T06:05:00.000Z', encounter: VISIT, consent: { consentId: 'cons-1' } },
      { id: 'd-2', hiType: 'DiagnosticReport', status: 'errored', hiuName: 'Sandbox Test Hospital', purposeCode: 'CAREMGT', createdAt: '2026-12-19T06:05:00.000Z', encounter: VISIT, consent: { consentId: 'cons-1' } },
    ],
  },
}

describe('record sharing on the patient overview', () => {
  const sharingCard = async () => (await screen.findByRole('heading', { name: 'Record sharing (ABDM)' })).closest('section')

  it('shows linked visits, a refused link with a retry, the consents and what was shared', async () => {
    const user = setup()
    useAbha({ sharing: { 'pt-000184': structuredClone(SHARING) } })
    renderRoute(pathFor(ROUTES.patientHub, { patientId: 'pt-000184' }))
    const card = await sharingCard()

    expect(await within(card).findByText('1 visit linked')).toBeInTheDocument()
    expect(within(card).getByText(/Consultation, Prescription · linked by the clinic/)).toBeInTheDocument()
    expect(within(card).getByText(/Vitals · linked by the patient/)).toBeInTheDocument()
    expect(within(card).getByText('ABDM-1026: Link token expired')).toBeInTheDocument()
    expect(within(card).getByText('Sandbox Test Hospital · Dr Test Requester')).toBeInTheDocument()
    expect(within(card).getByText('Care Management · Consultation, Lab or imaging report')).toBeInTheDocument()
    expect(within(card).getByText('Active')).toBeInTheDocument()
    expect(within(card).getByText('Records shared (2)')).toBeInTheDocument()
    expect(within(card).getByText(/not received/)).toBeInTheDocument()

    expect(within(card).getByText('ABDM-1204: Demographic details do not match')).toBeInTheDocument()
    await user.click(within(card).getByRole('button', { name: 'Try linking again' }))
    expect(calls('retryLinks')).toEqual([['pt-000184']])
    expect(await within(card).findByRole('status')).toHaveTextContent('Linking will be tried again within a minute.')
    await waitFor(() => expect(within(card).queryByRole('button', { name: 'Try linking again' })).not.toBeInTheDocument())
  })

  it('says when a retry is too soon after ABDM refused', async () => {
    const user = setup()
    useAbha({ sharing: { 'pt-000184': { ...structuredClone(SHARING), retry: { retried: false, waitSeconds: 300 } } } })
    renderRoute(pathFor(ROUTES.patientHub, { patientId: 'pt-000184' }))
    const card = await sharingCard()

    await user.click(await within(card).findByRole('button', { name: 'Try linking again' }))
    expect(await within(card).findByRole('status')).toHaveTextContent('Try again in 5 minutes.')
    expect(within(card).getByRole('button', { name: 'Try linking again' })).toBeInTheDocument()
  })

  it('says plainly when nothing is linked or shared', async () => {
    renderRoute(pathFor(ROUTES.patientHub, { patientId: 'pt-000184' }))
    const card = await sharingCard()

    expect(await within(card).findByText('Nothing linked')).toBeInTheDocument()
    expect(within(card).getByText(/No visits linked yet/)).toBeInTheDocument()
    expect(within(card).getByText('No one has asked for this patient’s records through ABDM.')).toBeInTheDocument()
    expect(within(card).queryByText(/Records shared/)).not.toBeInTheDocument()
  })

  it('is not shown to staff who do not manage ABDM', async () => {
    renderRoute(pathFor(ROUTES.patientHub, { patientId: 'pt-000184' }), undefined, { auth: authState({ permissions: ALL_PERMISSION_IDS.filter((id) => id !== 'abdm.manage') }) })

    expect(await screen.findByRole('heading', { name: 'ABHA (ABDM)' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Record sharing (ABDM)' })).not.toBeInTheDocument()
  })
})

const SHARES = [
  { id: 's-1', branchId: 'b-main', abhaNumber: '91-1111-2222-3333', abhaAddress: 'test.patient1990@sbx', tokenNumber: 'S-01', outcome: 'registered', status: 'waiting', heldReason: null, expiresAt: '2026-12-20T06:00:00.000Z', createdAt: '2026-12-20T05:00:00.000Z', closedAt: null, counter: { id: 'c-1', counterId: 'OPD1', name: 'OPD registration' }, branch: { id: 'b-main', name: 'Main Clinic' }, patient: { id: 'pt-000184', mrn: 'PT-000184', fullName: 'Test Patient', gender: 'male', mobile: '9845211029' } },
  { id: 's-2', branchId: 'b-main', abhaNumber: '91-4444-5555-6666', abhaAddress: 'second.tester@sbx', tokenNumber: 'S-02', outcome: 'held', status: 'held', heldReason: 'The shared profile has no PIN code, which a patient record needs.', expiresAt: '2026-12-20T06:00:00.000Z', createdAt: '2026-12-20T05:05:00.000Z', closedAt: null, counter: { id: 'c-1', counterId: 'OPD1', name: 'OPD registration' }, branch: { id: 'b-main', name: 'Main Clinic' }, patient: null, missing: ['PIN code'], profile: { ...TEST_PROFILE, abhaNumber: '91-4444-5555-6666', abhaAddress: 'second.tester@sbx', name: 'Second Tester', gender: 'female', dateOfBirth: '1985-11-02', mobile: '9000000002', pinCode: null } },
]

describe('Scan & Share at the desk', () => {
  it('shows each token with its patient, books the visit, and closes the entry', async () => {
    useAbha({ shares: JSON.parse(JSON.stringify(SHARES)) })
    const user = setup()
    renderRoute(ROUTES.scanShare)
    expect(await screen.findByText('S-01')).toBeInTheDocument()
    expect(screen.getByText('New patient registered')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Book visit' })).toHaveAttribute('href', pathFor(ROUTES.appointmentNew, { patientId: 'pt-000184' }))
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(calls('close')).toEqual([['s-1']]))

    await user.click(screen.getByRole('tab', { name: 'Needs the desk' }))
    expect(await screen.findByText('S-02')).toBeInTheDocument()
    expect(screen.getByText(/has no PIN code/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Register' })).toHaveAttribute('href', `${ROUTES.patientNew}?fromShare=s-2`)
  })

  it('matches a held entry to the record the desk chooses, with no typing', async () => {
    useAbha({ shares: JSON.parse(JSON.stringify(SHARES)) })
    const user = setup()
    renderRoute(ROUTES.scanShare)
    await user.click(await screen.findByRole('tab', { name: 'Needs the desk' }))
    await user.click(await screen.findByRole('button', { name: 'Match to a record' }))
    const drawer = screen.getByRole('dialog')
    expect(await within(drawer).findByText('Second Tester')).toBeInTheDocument()
    await type(user, within(drawer).getByLabelText('Search patients'), 'Test')
    await user.click(await within(drawer).findByLabelText(/Test Patient · PT-000184/))
    await user.click(within(drawer).getByRole('button', { name: 'Match to this record' }))
    await waitFor(() => expect(calls('assign')).toEqual([['s-2', 'pt-000184']]))
  })

  it('registers a held entry from what was shared, asking only for what is missing', async () => {
    useAbha({ shares: JSON.parse(JSON.stringify(SHARES)) })
    const user = setup()
    renderRoute(`${ROUTES.patientNew}?fromShare=s-2`)
    expect(await screen.findByText(/Shared at counter OPD1 · token S-02/)).toBeInTheDocument()
    expect(screen.getByLabelText(/Full legal name/)).toHaveValue('Second Tester')
    expect(screen.getByLabelText(/Full legal name/)).toHaveAttribute('readonly')
    expect(screen.getByLabelText(/PIN code/)).toHaveValue('')
    await type(user, screen.getByLabelText(/PIN code/), '500032')
    await user.click(screen.getByRole('button', { name: 'Register and link ABHA' }))
    await waitFor(() => expect(calls('shares.register')).toHaveLength(1), SLOW)
    expect(calls('shares.register')[0]).toEqual(['s-2', expect.objectContaining({ title: 'Ms.', fullName: 'Second Tester', gender: 'female', dateOfBirth: '1985-11-02', pinCode: '500032', homeBranchId: 'b-main' })])
  })
})

const GRANT = { id: 'art-1', status: 'granted', hipId: 'IN0410000183', hipName: 'Sandbox City Hospital', hiTypes: ['OPConsultation'], dateFrom: '2024-01-01T00:00:00.000Z', dateTo: '2026-12-20T00:00:00.000Z', eraseAt: '2027-01-19T00:00:00.000Z', dataStatus: 'received', dataRequestedAt: '2026-12-20T06:10:00.000Z', receivedAt: '2026-12-20T06:12:00.000Z', errorCode: null, errorMessage: null, endedAt: null, _count: { records: 1 } }
const OTHER_RECORDS = {
  requests: [{ id: 'rr-1', status: 'granted', hiTypes: ['OPConsultation', 'Prescription'], dateFrom: '2024-01-01T00:00:00.000Z', dateTo: '2026-12-20T00:00:00.000Z', eraseAt: '2027-01-19T00:00:00.000Z', requesterName: 'Siddharth Verma', requestedBy: { fullName: 'Siddharth Verma' }, purposeCode: 'CAREMGT', errorCode: null, errorMessage: null, createdAt: '2026-12-20T06:00:00.000Z', decidedAt: '2026-12-20T06:05:00.000Z', artefacts: [GRANT] }],
  records: [{ id: 'rec-1', careContextReference: 'OPD-2025-0412', hiType: 'OPConsultation', title: 'Consultation Report', recordDate: '2025-03-14T04:30:00.000Z', checksumOk: true, receivedAt: '2026-12-20T06:12:00.000Z', eraseAt: '2027-01-19T00:00:00.000Z', artefactId: 'art-1', hipId: 'IN0410000183', hipName: 'Sandbox City Hospital' }],
}
const RECEIVED_DOCUMENT = {
  resourceType: 'Bundle',
  entry: [
    { fullUrl: 'urn:uuid:c1', resource: { resourceType: 'Composition', title: 'Consultation Report', date: '2025-03-14T04:30:00Z', section: [{ title: 'Chief complaints', entry: [{ reference: 'urn:uuid:cond1' }] }, { title: 'Plan', text: { div: '<div><p>Review in two weeks</p><img src="x" alt="planted"></div>' } }] } },
    { fullUrl: 'urn:uuid:cond1', resource: { resourceType: 'Condition', code: { text: 'Low back pain' } } },
  ],
}

describe('records from other facilities in the chart', () => {
  const otherCard = async () => (await screen.findByRole('heading', { name: 'From other facilities (ABDM)' })).closest('section')

  it('sends a request in the doctor’s name, for the chosen types and dates', async () => {
    const user = setup()
    renderRoute(pathFor(ROUTES.patientRecords, { patientId: 'pt-000184' }))
    const card = await otherCard()
    expect(await within(card).findByText(/No records have been requested/)).toBeInTheDocument()

    await user.click(within(card).getByRole('button', { name: 'Request records' }))
    const drawer = screen.getByRole('dialog')
    await user.click(within(drawer).getByLabelText('Discharge summary'))
    await user.click(within(drawer).getByLabelText('Immunisation record'))
    await type(user, within(drawer).getByLabelText('Records from'), '2024-01-01')
    await type(user, within(drawer).getByLabelText('Records to'), '2025-06-30')
    await user.selectOptions(within(drawer).getByLabelText('Keep the records for'), '90')
    await user.click(within(drawer).getByRole('button', { name: 'Send request' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(calls('requestRecords')).toEqual([['pt-000184', { branchId: 'b-main', hiTypes: ['OPConsultation', 'Prescription', 'DiagnosticReport', 'ImmunizationRecord'], dateFrom: '2024-01-01', dateTo: '2025-06-30', keepDays: 90 }]])
    expect(within(card).getByRole('status')).toHaveTextContent('The patient approves it in their ABHA app')
    expect(await within(card).findByText('Sending to ABDM')).toBeInTheDocument()
  })

  it('shows the server’s reason when a request cannot be made', async () => {
    const user = setup()
    useAbha({ requestRefusal: { code: 'REGISTRATION_REQUIRED', message: 'ABDM needs the requesting doctor’s medical council registration number. Add it to your staff profile first.' } })
    renderRoute(pathFor(ROUTES.patientRecords, { patientId: 'pt-000184' }))
    const card = await otherCard()

    await user.click(within(card).getByRole('button', { name: 'Request records' }))
    const drawer = screen.getByRole('dialog')
    await user.click(within(drawer).getByRole('button', { name: 'Send request' }))
    expect(await within(drawer).findByRole('alert')).toHaveTextContent('medical council registration number')

    // Checked on the screen too, before anything is sent.
    for (const label of ['Consultation', 'Prescription', 'Lab or imaging report', 'Discharge summary']) await user.click(within(drawer).getByLabelText(label))
    await user.click(within(drawer).getByRole('button', { name: 'Send request' }))
    expect(within(drawer).getByRole('alert')).toHaveTextContent('Choose at least one record type.')
    expect(calls('requestRecords')).toHaveLength(1)
  })

  it('lists what was granted and received, opens a record read-only, and asks again', async () => {
    const user = setup()
    useAbha({ otherRecords: { 'pt-000184': structuredClone(OTHER_RECORDS) }, documents: { 'rec-1': RECEIVED_DOCUMENT } })
    renderRoute(pathFor(ROUTES.patientRecords, { patientId: 'pt-000184' }))
    const card = await otherCard()

    expect(await within(card).findByText('Approved')).toBeInTheDocument()
    expect(within(card).getByText('Consultation, Prescription')).toBeInTheDocument()
    expect(within(card).getByText(/Sandbox City Hospital · Consultation$/)).toBeInTheDocument()
    expect(within(card).getByText('Received')).toBeInTheDocument()

    await user.click(within(card).getByRole('button', { name: 'Open' }))
    const drawer = screen.getByRole('dialog')
    expect(await within(drawer).findByText('Low back pain')).toBeInTheDocument()
    expect(within(drawer).getByText('Review in two weeks')).toBeInTheDocument()
    expect(within(drawer).queryByRole('img')).not.toBeInTheDocument()
    expect(calls('openRecord')).toEqual([['rec-1']])
    await user.click(within(drawer).getByRole('button', { name: 'Close' }))

    await user.click(within(card).getByRole('button', { name: 'Ask again' }))
    expect(calls('refetchRecords')).toEqual([['art-1']])
    expect(await within(card).findByText('Waiting for records')).toBeInTheDocument()
    await user.click(within(card).getByRole('button', { name: 'Ask ABDM for an update' }))
    expect(calls('checkRequest')).toEqual([['rr-1']])
  })

  it('is not shown to staff who cannot request records', async () => {
    renderRoute(pathFor(ROUTES.patientRecords, { patientId: 'pt-000184' }), undefined, { auth: authState({ permissions: ALL_PERMISSION_IDS.filter((id) => id !== 'clinical.abdm_records') }) })
    expect(await screen.findByRole('heading', { name: /Current care context/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'From other facilities (ABDM)' })).not.toBeInTheDocument()
  })
})
