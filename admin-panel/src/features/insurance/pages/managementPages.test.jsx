import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { ROUTES } from '../../../config/routes'
import { authState } from '../../../test/auth'
import { billingFake } from '../../../test/fixtures/billingFake'
import { createConfigApi, SAVED_PARTNERS } from '../../../test/fixtures/configApi'
import { apiPolicy, createInsuranceApi } from '../../../test/fixtures/insuranceApi'
import { createWorkspaceApi } from '../../../test/fixtures/workspaceApi'
import { renderRoute } from '../../../test/renderRoute'

const STAMP = '2026-01-01T09:00:00.000Z'
const MEMBERS = { registered: 3, active: 2, byPartner: [{ partnerId: 'p-star', registered: 3, active: 2 }, { partnerId: 'p-mdi', registered: 1, active: 1 }] }
const agreement = (overrides = {}) => ({
  id: 'a-1', code: 'AGR-0001', insurerId: 'p-star', tpaId: 'p-mdi', reference: 'STAR-HYD-01', startDate: '2026-01-01', endDate: '2027-12-31', status: 'active', methods: ['cashless', 'reimbursement'], coverage: ['opd', 'diagnostics'], branchIds: ['b-main'], notes: '', version: 2,
  document: null, createdAt: STAMP, updatedAt: STAMP, createdBy: 'Siddharth Verma', activatedAt: STAMP, activatedBy: 'Siddharth Verma', endedAt: null, endedBy: null, endedOn: null, ...overrides,
})

const setup = () => userEvent.setup({ delay: null })
const dialog = () => within(screen.getByRole('dialog'))
const panel = (name) => within(screen.getByRole('heading', { level: 2, name }).closest('section'))
const figure = (region, label) => within(region).getByText(label, { selector: 'dt' }).parentElement

function seed({ accepts = true, partners = SAVED_PARTNERS, agreements = [agreement()], members = MEMBERS } = {}) {
  const config = createConfigApi({ partners, agreements, members })
  config.state.organisation.acceptsInsurance = accepts
  return billingFake.useConfig(config)
}
const seedDisabled = () => seed({ accepts: false, partners: [], agreements: [], members: { registered: 0, active: 0, byPartner: [] } })

describe('insurance on the dashboard', () => {
  it('shows the clinic figures and each provider', async () => {
    seed()
    renderRoute(ROUTES.dashboard)
    const section = await screen.findByRole('region', { name: 'Insurance overview' })
    expect(await within(section).findByText('Enabled')).toBeInTheDocument()
    expect(figure(section, 'Insurance providers')).toHaveTextContent('Insurance providers1')
    expect(figure(section, 'Active agreements')).toHaveTextContent('Active agreements1')
    expect(figure(section, 'Insurance members')).toHaveTextContent('Insurance members32 active')

    const provider = within(within(section).getByRole('row', { name: /Star Health/ }))
    for (const text of ['Medi Assist', 'STAR-HYD-01', 'Active', 'Cashless billing, Reimbursement support', 'Main Clinic', 'OPD consultations, Diagnostics', '2 active']) expect(provider.getByText(text)).toBeInTheDocument()
    expect(within(section).getByRole('link', { name: /Manage insurance/ })).toHaveAttribute('href', ROUTES.insurance)
  })

  it('offers to configure insurance when it is disabled', async () => {
    seedDisabled()
    renderRoute(ROUTES.dashboard)
    const section = await screen.findByRole('region', { name: 'Insurance overview' })
    expect(await within(section).findByText('Disabled')).toBeInTheDocument()
    expect(within(section).getByRole('link', { name: 'Configure Insurance' })).toHaveAttribute('href', ROUTES.insuranceConfigure)
    expect(within(section).queryByRole('table')).not.toBeInTheDocument()
  })

  it('is left out, and not requested, for people who do not manage the clinic', async () => {
    seed()
    renderRoute(ROUTES.dashboard, undefined, { auth: authState({ permissions: ['dashboard.view', 'dashboard.telemetry', 'bookings.view', 'patients.view', 'staff.view'] }) })
    await screen.findByText('22 scheduled')
    expect(screen.queryByRole('region', { name: 'Insurance overview' })).not.toBeInTheDocument()
    expect(billingFake.config.state.calls.filter(([name]) => name === 'insuranceOverview')).toEqual([])
  })

  it('keeps the rest of the dashboard when the insurance figures fail, and retries', async () => {
    const user = setup()
    const config = seed()
    const working = config.api.insuranceOverview
    config.api.insuranceOverview = async () => {
      throw new Error('Something went wrong. Please try again.')
    }
    renderRoute(ROUTES.dashboard)
    const section = await screen.findByRole('region', { name: 'Insurance overview' })
    expect(await within(section).findByText('Something went wrong. Please try again.')).toBeInTheDocument()
    expect(screen.getByText('22 scheduled')).toBeInTheDocument()
    config.api.insuranceOverview = working
    await user.click(within(section).getByRole('button', { name: 'Try again' }))
    expect(await within(section).findByText('Enabled')).toBeInTheDocument()
  })

  it('updates when insurance records change elsewhere', async () => {
    const handlers = new Map()
    billingFake.useWorkspace(createWorkspaceApi({ stream: () => ({ addEventListener: (type, handler) => handlers.set(type, handler), close: () => {} }) }))
    const config = seed()
    renderRoute(ROUTES.dashboard)
    const section = await screen.findByRole('region', { name: 'Insurance overview' })
    await within(section).findByText('Enabled')

    config.state.agreements[0].status = 'ended'
    config.state.members.registered = 4
    act(() => handlers.get('insurance')({ data: '{"id":"x"}' }))
    await waitFor(() => expect(figure(section, 'Active agreements')).toHaveTextContent('Active agreements0'))
    expect(figure(section, 'Insurance members')).toHaveTextContent('Insurance members42 active')
  })
})

describe('insurance management', () => {
  it('shows providers, TPAs, agreements, coverage, members and claims', async () => {
    seed({ agreements: [agreement(), agreement({ id: 'a-0', code: 'AGR-0000', reference: 'STAR-HYD-00', status: 'expired', endDate: '2025-12-31' })] })
    billingFake.useInsurance(createInsuranceApi({ policies: [{ ...apiPolicy({ verification: 'verified' }), patient: { id: 'pt-1', mrn: 'PT-000001', fullName: 'Rohit Mehta' } }] }))
    renderRoute(ROUTES.insurance)

    await screen.findByRole('heading', { level: 2, name: 'Agreements' })
    expect(panel('Agreements').getByText('Expired')).toBeInTheDocument()
    expect(panel('Covered branches').getByText('Not covered')).toBeInTheDocument()
    expect(panel('TPAs').getByText('Medi Assist')).toBeInTheDocument()
    expect(await panel('Members and policies').findByRole('link', { name: 'Rohit Mehta' })).toHaveAttribute('href', '/patients/pt-1/insurance')
    expect(panel('Members and policies').getByText('1–1 of 1 policy')).toBeInTheDocument()
    expect(await screen.findByText('No claims yet.')).toBeInTheDocument()
  })

  it('filters the members', async () => {
    const user = setup()
    seed()
    renderRoute(ROUTES.insurance)
    await user.selectOptions(await screen.findByLabelText('Policy status'), 'active')
    expect(await screen.findByText('No policies match these filters.')).toBeInTheDocument()
    expect(billingFake.insurance.state.calls.filter(([name]) => name === 'policyRegister').at(-1)[1]).toMatchObject({ state: 'active', page: 1 })
  })

  it('ends an agreement and updates what is covered', async () => {
    const user = setup()
    seed()
    renderRoute(ROUTES.insurance)
    await user.click(await screen.findByRole('button', { name: 'End STAR-HYD-01' }))
    await user.click(dialog().getByRole('button', { name: 'End agreement' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'End STAR-HYD-01' })).not.toBeInTheDocument())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(panel('Agreements').getByText('Ended')).toBeInTheDocument()
    expect(panel('Covered branches').queryByText('Covered')).not.toBeInTheDocument()
  })

  it('adds an agreement as a draft and activates it', async () => {
    const user = setup()
    seed({ agreements: [] })
    renderRoute(ROUTES.insurance)
    await user.click(await screen.findByRole('button', { name: 'Add agreement' }))
    const drawer = dialog()
    await user.click(drawer.getByRole('button', { name: 'Save draft' }))
    expect(drawer.getByText('Choose the insurance company.')).toBeInTheDocument()
    await user.selectOptions(drawer.getByLabelText(/Insurance company/), 'p-star')
    await user.type(drawer.getByLabelText(/Agreement \/ reference number/), 'STAR-NEW')
    fireEvent.change(drawer.getByLabelText(/Start date/), { target: { value: '2026-11-01' } })
    fireEvent.change(drawer.getByLabelText(/Expiry date/), { target: { value: '2027-10-31' } })
    for (const name of ['Cashless billing', 'Main Clinic', 'OPD consultations']) await user.click(await drawer.findByRole('checkbox', { name }))
    await user.click(drawer.getByRole('button', { name: 'Save draft' }))

    expect(await screen.findByText('1 draft agreement to activate')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Activate STAR-NEW' }))
    expect(dialog().getByRole('button', { name: 'Activate agreement' })).toBeDisabled()
    await user.click(dialog().getByRole('checkbox'))
    await user.click(dialog().getByRole('button', { name: 'Activate agreement' }))
    expect(await screen.findByRole('button', { name: 'End STAR-NEW' })).toBeInTheDocument()
  })

  it('adds a TPA and turns an insurer off', async () => {
    const user = setup()
    seed()
    renderRoute(ROUTES.insurance)
    await user.click(await screen.findByRole('button', { name: 'Add TPA' }))
    await user.selectOptions(dialog().getByRole('combobox'), 'Vidal Health TPA')
    await user.click(dialog().getByRole('button', { name: 'Add TPA' }))
    expect(await screen.findByRole('button', { name: 'Turn off Vidal Health TPA' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Turn off Star Health' }))
    await user.click(dialog().getByRole('button', { name: 'Turn off' }))
    expect(await screen.findByRole('button', { name: 'Turn on Star Health' })).toBeInTheDocument()
  })

  it('refuses to turn insurance off while an agreement is active', async () => {
    const user = setup()
    seed()
    renderRoute(ROUTES.insurance)
    await user.click(await screen.findByRole('button', { name: 'Turn insurance off' }))
    await user.click(dialog().getByRole('button', { name: 'Turn insurance off' }))
    expect(await dialog().findByRole('alert')).toHaveTextContent('End the active agreements')
    expect(billingFake.config.state.organisation.acceptsInsurance).toBe(true)
  })

  it('configures a clinic that registered without insurance', async () => {
    const user = setup()
    seedDisabled()
    const router = renderRoute(ROUTES.insurance)
    expect(await screen.findByText('Insurance is disabled for this clinic')).toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: 'Configure Insurance' }))
    await user.click(await screen.findByRole('radio', { name: /Yes, we accept insurance/ }))
    await user.click(screen.getByRole('checkbox', { name: /Niva Bupa/ }))
    await user.click(screen.getByRole('checkbox', { name: 'I will add this agreement later' }))
    await user.click(screen.getByRole('button', { name: 'Save insurance setup' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(ROUTES.insurance))
    expect(await screen.findByRole('button', { name: 'Turn off Niva Bupa Health Insurance' })).toBeInTheDocument()
  })
})
