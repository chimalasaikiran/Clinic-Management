import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pathFor, ROUTES } from '../../../config/routes'
import { ALL_PERMISSION_IDS } from '../../role-management/data/roles'
import { authState } from '../../../test/auth'
import { billingFake } from '../../../test/fixtures/billingFake'
import { createConfigApi, SAVED_PARTNERS } from '../../../test/fixtures/configApi'
import { apiClaim, apiOptions, apiPolicy, createInsuranceApi } from '../../../test/fixtures/insuranceApi'
import { apiPatient, createPatientsApi } from '../../../test/fixtures/patientsApi'
import { renderBillingRoute, renderRoute } from '../../../test/renderRoute'

const patients = vi.hoisted(() => ({ api: null }))
vi.mock('../../patients/api', async (importOriginal) => {
  const actual = await importOriginal()
  const forward = (name) => new Proxy({}, { get: (_, method) => (...args) => patients.api[name][method](...args) })
  return { ...actual, patientsApi: forward('patientsApi'), appointmentsApi: forward('appointmentsApi'), practitionersApi: forward('practitionersApi'), branchesApi: forward('branchesApi'), clinicalApi: forward('clinicalApi') }
})

const setup = () => userEvent.setup({ delay: null })
const calls = (name) => billingFake.insurance.state.calls.filter(([call]) => call === name).map(([, ...args]) => args)
const withRole = (...permissions) => ({ auth: authState({ permissions, roles: [{ id: 'r', name: 'Staff' }] }) })
const RECEPTION = ['patients.view', 'patients.create', 'bookings.view', 'insurance.view', 'insurance.policies', 'insurance.claims']
const detail = pathFor(ROUTES.insuranceClaim, { claimId: 'clm-1' })
const tab = pathFor(ROUTES.patientInsurance, { patientId: 'pt-000184' })

beforeEach(() => {
  patients.api = createPatientsApi({ patients: [apiPatient({ id: 'pt-000184', mrn: 'PT-000184', fullName: 'Ananya Sharma', mobile: '9845211029' })] }).api
})

describe('navigation and access', () => {
  it('shows both insurance sections to the owner and highlights the open one', async () => {
    renderRoute(ROUTES.insuranceClaims)
    const nav = await screen.findByRole('navigation', { name: 'Primary' })
    expect(within(nav).getByRole('link', { name: 'Insurance Claims' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('link', { name: 'Insurance Management' })).toHaveAttribute('href', ROUTES.insurance)
  })

  it('hides agreement management from reception and refuses the address', async () => {
    renderRoute(ROUTES.insurance, undefined, withRole(...RECEPTION))
    expect(await screen.findByText('You do not have access to this page')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Insurance Claims' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Insurance Management' })).not.toBeInTheDocument()
  })

  it('refuses claims to someone without the permission', async () => {
    renderRoute(ROUTES.insuranceClaims, undefined, withRole('patients.view'))
    expect(await screen.findByText('You do not have access to this page')).toBeInTheDocument()
  })

  it('refuses the reports without report access', async () => {
    renderRoute(ROUTES.insuranceReports, undefined, withRole(...RECEPTION))
    expect(await screen.findByText('You do not have access to this page')).toBeInTheDocument()
  })
})

describe('ending an agreement', () => {
  const agreement = (overrides = {}) => ({
    id: 'a-1', code: 'AGR-0001', insurerId: 'p-star', tpaId: 'p-mdi', reference: 'STAR-HYD-01', startDate: '2026-01-01', endDate: '2027-12-31', status: 'active', methods: ['cashless'], coverage: ['opd'], branchIds: ['b-main'], notes: '', version: 2,
    document: null, createdAt: '2026-01-01T09:00:00.000Z', updatedAt: '2026-01-01T09:00:00.000Z', createdBy: 'Siddharth Verma', activatedAt: '2026-01-01T09:00:00.000Z', activatedBy: 'Siddharth Verma', endedAt: null, endedBy: null, endedOn: null, ...overrides,
  })
  const seed = (...agreements) => {
    const api = createConfigApi({ partners: SAVED_PARTNERS, agreements })
    api.state.organisation.acceptsInsurance = true
    return billingFake.useConfig(api)
  }
  const details = pathFor(ROUTES.insuranceAgreementDetail, { agreementId: 'a-1' })

  it('asks first, then shows who ended it and when', async () => {
    const user = setup()
    seed(agreement())
    renderRoute(details)
    await user.click(await screen.findByRole('button', { name: 'End Agreement' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Keep agreement' }))
    expect(billingFake.config.state.agreements[0].status).toBe('active')

    await user.click(screen.getByRole('button', { name: 'End Agreement' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'End agreement' }))
    expect(await screen.findByText(/It cannot be used for new claims\. Claims made under it are kept/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'End Agreement' })).not.toBeInTheDocument()
    expect(billingFake.config.state.calls.filter(([name]) => name === 'endAgreement')).toEqual([['endAgreement', 'a-1', 2]])
  })

  it('keeps the dialog open with the reason when ending fails', async () => {
    const user = setup()
    const api = seed(agreement())
    renderRoute(details)
    await user.click(await screen.findByRole('button', { name: 'End Agreement' }))
    api.state.agreements[0].version = 3
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'End agreement' }))
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toBeInTheDocument()
  })
})

describe('patient insurance tab', () => {
  it('adds a policy, uploads the card and verifies it', async () => {
    const user = setup()
    renderRoute(tab, undefined, withRole(...RECEPTION))
    await user.click(await screen.findByRole('button', { name: 'Add policy' }))
    const drawer = screen.getByRole('dialog', { name: 'Add insurance policy' })
    await user.click(within(drawer).getByRole('button', { name: 'Save policy' }))
    expect(within(drawer).getByText('Choose the insurer.')).toBeInTheDocument()
    expect(calls('createPolicy')).toEqual([])

    await within(drawer).findByRole('option', { name: 'Star Health' })
    await user.selectOptions(within(drawer).getByLabelText(/^Insurer/), 'Star Health')
    await user.selectOptions(within(drawer).getByLabelText(/^TPA/), 'Medi Assist')
    await user.type(within(drawer).getByLabelText(/^Policy number/), 'SH-2026-1001')
    fireEvent.change(within(drawer).getByLabelText(/^Start date/), { target: { value: '2026-01-01' } })
    fireEvent.change(within(drawer).getByLabelText(/^Expiry date/), { target: { value: '2099-12-31' } })
    await user.type(within(drawer).getByLabelText(/^Sum insured/), '500000')
    await user.selectOptions(within(drawer).getByLabelText(/^Policy type/), 'Individual')
    await user.click(within(drawer).getByRole('checkbox', { name: 'Eligible for cashless claims' }))
    await user.click(within(drawer).getByRole('button', { name: 'Save policy' }))
    expect(await screen.findByText('Policy SH-2026-1001 · Medi Assist')).toBeInTheDocument()
    expect(calls('createPolicy')[0][0]).toMatchObject({ patientId: 'pt-000184', insurerId: 'p-star', tpaId: 'p-mdi', holderName: 'Ananya Sharma', sumInsured: 500000, availableCover: null, cashless: true, reimbursement: false })

    await user.selectOptions(screen.getByLabelText('Document type'), 'Insurance card – front')
    await user.upload(screen.getByLabelText('Upload document'), new File(['png'], 'front.png', { type: 'image/png' }))
    expect(await screen.findByRole('link', { name: 'View front.png' })).toBeInTheDocument()
    expect(calls('addPolicyDocument')).toEqual([[expect.any(String), 'card_front', 'front.png']])
    await user.click(screen.getByRole('button', { name: 'Mark as verified' }))
    expect(await screen.findByText('Verified')).toBeInTheDocument()
  })

  it('shows an expired policy clearly and keeps archived ones', async () => {
    const user = setup()
    billingFake.useInsurance(createInsuranceApi({ policies: [apiPolicy({ expired: true, expiryDate: '2026-03-31' }), apiPolicy({ id: 'pol-2', policyNumber: 'SH-OLD', archivedAt: '2026-01-01T00:00:00Z' })] }))
    renderRoute(tab)
    expect(await screen.findByText('Expired on 31 Mar 2026')).toBeInTheDocument()
    expect(screen.queryByText(/Policy SH-OLD/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show archived policies (1)' }))
    expect(screen.getByText(/Policy SH-OLD/)).toBeInTheDocument()
    await user.click(screen.getAllByRole('button', { name: 'History' })[0])
    expect(await screen.findByText('Details changed: expiry date')).toBeInTheDocument()
  })

  it('is read-only for a therapist and absent without the permission', async () => {
    billingFake.useInsurance(createInsuranceApi({ policies: [apiPolicy()] }))
    renderRoute(tab, undefined, withRole('patients.view', 'clinical.read', 'insurance.view'))
    expect(await screen.findByText(/Policy SH-2026-1001/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add policy' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Upload document')).not.toBeInTheDocument()
  })

  it('hides the tab without the permission', async () => {
    renderRoute(pathFor(ROUTES.patientHub, { patientId: 'pt-000184' }), undefined, withRole('patients.view'))
    const tabs = await screen.findByRole('navigation', { name: 'Patient sections' })
    expect(within(tabs).queryByRole('link', { name: 'Insurance' })).not.toBeInTheDocument()
  })
})

describe('creating a claim', () => {
  it('goes from the invoice through review to a saved draft', async () => {
    const user = setup()
    const router = renderRoute(ROUTES.insuranceClaimNew, undefined, withRole(...RECEPTION))
    await user.click(await screen.findByRole('link', { name: 'Claim INV-000001' }))
    expect(await screen.findByLabelText(/^Insurance policy/)).toHaveValue('pol-1')
    expect(screen.getByLabelText(/^Insurance agreement/)).toHaveValue('a-1')
    await user.click(screen.getByRole('button', { name: 'Review claim' }))
    expect(screen.getByText('Choose cashless or reimbursement.')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: /Cashless/ }))
    const amount = screen.getByLabelText(/^Amount requested/)
    expect(amount).toHaveValue('8000')
    await user.clear(amount)
    await user.type(amount, '7500')
    await user.click(screen.getByRole('button', { name: 'Review claim' }))
    expect(screen.getByText('₹7,500.00 of ₹10,000.00')).toBeInTheDocument()
    expect(calls('createClaim')).toEqual([])
    await user.click(screen.getByRole('button', { name: 'Save draft claim' }))

    expect(await screen.findByText('CLM-000001 is saved as a draft.')).toBeInTheDocument()
    expect(router.state.location.pathname).toMatch(/^\/insurance\/claims\/clm-new/)
    expect(calls('createClaim')[0][0]).toMatchObject({ invoiceId: 'inv-1', policyId: 'pol-1', agreementId: 'a-1', method: 'cashless', requestedAmount: 7500, practitionerId: 'dr-1' })
    // Reception prepares drafts; submitting belongs to billing.
    expect(screen.queryByRole('button', { name: 'Mark as submitted' })).not.toBeInTheDocument()
  })

  it('explains an expired policy and an inactive agreement', async () => {
    const user = setup()
    renderRoute(`${ROUTES.insuranceClaimNew}?invoice=inv-1`)
    await user.selectOptions(await screen.findByLabelText(/^Insurance agreement/), 'a-0')
    await user.click(screen.getByRole('button', { name: 'Review claim' }))
    expect(screen.getByText('The agreement is not active.')).toBeInTheDocument()
    await user.selectOptions(screen.getByLabelText(/^Insurance policy/), 'pol-0')
    await user.click(screen.getByRole('button', { name: 'Review claim' }))
    expect(screen.getByText('This policy has expired.')).toBeInTheDocument()
  })

  it('points to the existing claim, or to adding a policy', async () => {
    billingFake.useInsurance(createInsuranceApi({ options: apiOptions({ openClaim: { id: 'clm-1', reference: 'CLM-000001', status: 'draft' } }) }))
    renderRoute(`${ROUTES.insuranceClaimNew}?invoice=inv-1`)
    expect(await screen.findByRole('link', { name: 'Open CLM-000001' })).toHaveAttribute('href', detail)
  })

  it('edits a draft but not a submitted claim', async () => {
    const user = setup()
    billingFake.useInsurance(createInsuranceApi({ claims: [apiClaim(), apiClaim({ id: 'clm-2', status: 'submitted', submittedOn: '2026-11-02' })] }))
    const router = renderRoute(pathFor(ROUTES.insuranceClaimEdit, { claimId: 'clm-1' }))
    const amount = await screen.findByLabelText(/^Amount requested/)
    await user.clear(amount)
    await user.type(amount, '6000')
    await user.click(screen.getByRole('button', { name: 'Review claim' }))
    await user.click(screen.getByRole('button', { name: 'Save draft claim' }))
    await waitFor(() => expect(calls('updateClaim')[0]).toEqual(['clm-1', expect.objectContaining({ requestedAmount: 6000, version: 1 })]))
    await router.navigate(pathFor(ROUTES.insuranceClaimEdit, { claimId: 'clm-2' }))
    expect(await screen.findByText('Only a draft claim can be edited')).toBeInTheDocument()
  })

  it('starts from the invoice page for those who may create claims', async () => {
    const [invoice] = billingFake.current.state.invoices
    const path = pathFor(ROUTES.billingInvoice, { invoiceId: invoice.reference })
    await renderBillingRoute(path)
    expect(await screen.findByRole('link', { name: 'Create Insurance Claim' })).toHaveAttribute('href', `${ROUTES.insuranceClaimNew}?invoice=${invoice.id}`)
  })

  it('leaves the invoice page as it was for everyone else', async () => {
    const [invoice] = billingFake.current.state.invoices
    const permissions = ALL_PERMISSION_IDS.filter((id) => !id.startsWith('insurance.'))
    await renderBillingRoute(pathFor(ROUTES.billingInvoice, { invoiceId: invoice.reference }), undefined, { auth: authState({ permissions }) })
    expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Create Insurance Claim' })).not.toBeInTheDocument()
  })
})

describe('following a claim', () => {
  const open = (overrides, options) => {
    billingFake.useInsurance(createInsuranceApi({ claims: [apiClaim(overrides)] }))
    return renderRoute(detail, undefined, options)
  }
  const save = (user) => user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save status' }))

  it('is submitted, queried, approved and settled, with the history kept', async () => {
    const user = setup()
    open()
    await user.click(await screen.findByRole('button', { name: 'Mark as submitted' }))
    await save(user)
    expect(screen.getByText('Enter the insurer or TPA reference.')).toBeInTheDocument()
    await user.type(screen.getByLabelText('TPA claim reference'), 'MA-551')
    await save(user)
    expect(await screen.findByText('CLM-000001 is now submitted.')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Record a query' }))
    await user.type(screen.getByLabelText(/What was asked/), 'Send the prescription')
    await save(user)
    expect(await screen.findByText('Send the prescription')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Submit again' }))
    expect(screen.queryByLabelText(/Submitted on/)).not.toBeInTheDocument()
    await save(user)

    await user.click(await screen.findByRole('button', { name: 'Record approval' }))
    const approved = screen.getByLabelText(/Approved amount/)
    await user.clear(approved)
    await user.type(approved, '7000')
    await save(user)
    await user.click(await screen.findByRole('button', { name: 'Record settlement' }))
    const settled = screen.getByLabelText(/Settled amount/)
    await user.clear(settled)
    await user.type(settled, '6300')
    await user.type(screen.getByLabelText(/Payment reference/), 'UTR-889')
    await save(user)
    expect(screen.getByText(/Explain why less than the approved amount/)).toBeInTheDocument()
    await user.type(screen.getByLabelText('Remarks'), 'TDS at 10%')
    await save(user)

    expect(await screen.findByText('Record the payment in Billing')).toBeInTheDocument()
    expect(screen.getByText('Approved → Settled')).toBeInTheDocument()
    expect(screen.getByText('Query raised → Submitted')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Record / })).not.toBeInTheDocument()
    expect(calls('moveClaim').map(([, body]) => body.to)).toEqual(['submitted', 'query', 'submitted', 'approved', 'settled'])
  })

  it('records a rejection with its reason', async () => {
    const user = setup()
    open({ status: 'submitted', submittedOn: '2026-11-02' })
    await user.click(await screen.findByRole('button', { name: 'Record rejection' }))
    await save(user)
    expect(screen.getByText('Enter the reason for the rejection.')).toBeInTheDocument()
    await user.type(screen.getByLabelText(/Rejection reason/), 'Waiting period')
    await save(user)
    expect(await screen.findByText('Waiting period')).toBeInTheDocument()
  })

  it('lets a therapist add treatment documents only', async () => {
    const user = setup()
    open({}, withRole('patients.view', 'clinical.read', 'clinical.write', 'insurance.view'))
    const kinds = await screen.findByLabelText('Document type')
    expect(within(kinds).getAllByRole('option').map((option) => option.textContent)).toEqual(['Choose the type', 'Treatment notes', 'Prescription', 'Medical report', 'Discharge summary'])
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument()
    await user.upload(screen.getByLabelText('Upload document'), new File(['%PDF'], 'notes.pdf', { type: 'application/pdf' }))
    expect(screen.getByText('Choose the document type first.')).toBeInTheDocument()
    await user.selectOptions(kinds, 'Treatment notes')
    await user.upload(screen.getByLabelText('Upload document'), new File(['%PDF'], 'notes.pdf', { type: 'application/pdf' }))
    expect(await screen.findByRole('link', { name: 'Download notes.pdf' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove notes.pdf' })).not.toBeInTheDocument()
  })

  it('discards a draft after confirming', async () => {
    const user = setup()
    const router = open()
    await user.click(await screen.findByRole('button', { name: 'Discard' }))
    await user.click(screen.getByRole('button', { name: 'Discard draft' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(ROUTES.insuranceClaims))
    expect(billingFake.insurance.state.claims).toEqual([])
  })
})

describe('claims list and reports', () => {
  beforeEach(() => {
    billingFake.useInsurance(createInsuranceApi({
      claims: [
        apiClaim({ status: 'submitted', submittedOn: '2026-11-02' }),
        ...Array.from({ length: 29 }, (_, index) => apiClaim({ id: `clm-${index + 2}`, reference: `CLM-0000${String(index + 2).padStart(2, '0')}` })),
      ],
    }))
  })

  it('shows the totals, filters, sorts and pages', async () => {
    const user = setup()
    const router = renderRoute(ROUTES.insuranceClaims)
    expect(await screen.findByText('Showing 1–25 of 30')).toBeInTheDocument()
    expect(screen.getByText('₹8,000.00', { selector: 'dd' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Showing 26–30 of 30')).toBeInTheDocument()

    await user.selectOptions(screen.getByLabelText('Status'), 'submitted')
    expect(await screen.findByText('Showing 1–1 of 1')).toBeInTheDocument()
    await user.selectOptions(screen.getByLabelText('Sort by'), 'requestedAmount:desc')
    await waitFor(() => expect(calls('claims').at(-1)[0]).toMatchObject({ status: 'submitted', sort: 'requestedAmount', order: 'desc', page: 1 }))

    await user.click(screen.getByRole('link', { name: 'View CLM-000001' }))
    await user.click(await screen.findByRole('link', { name: 'Insurance Claims', current: false }))
    expect(router.state.location.search).toContain('status=submitted')
  })

  it('reports by insurer, TPA and branch', async () => {
    renderRoute(ROUTES.insuranceReports)
    for (const title of ['Claims by insurer', 'Claims by TPA', 'Claims by branch']) expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled()
  })
})
