import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { ROUTES } from '../../../config/routes'
import { billingFake } from '../../../test/fixtures/billingFake'
import { createConfigApi } from '../../../test/fixtures/configApi'
import { renderRoute } from '../../../test/renderRoute'

const STAR = 'Star Health and Allied Insurance'
const MEDI = 'Medi Assist Insurance TPA'
const setup = () => userEvent.setup({ delay: null })
const callsTo = (name) => billingFake.config.state.calls.filter(([call]) => call === name).map(([, ...args]) => args)
const registering = () => billingFake.useConfig(createConfigApi({ organisation: { ...createConfigApi().state.organisation, status: 'onboarding' } }))

async function fillAgreement(user) {
  await user.click(await screen.findByRole('radio', { name: /Yes, we accept insurance/ }))
  await user.click(screen.getByRole('checkbox', { name: new RegExp(STAR) }))
  await user.click(screen.getByRole('checkbox', { name: new RegExp(MEDI) }))
  const agreement = within(screen.getByRole('group', { name: STAR }))
  await user.selectOptions(agreement.getByLabelText('Servicing TPA'), MEDI)
  await user.type(agreement.getByLabelText(/Agreement \/ reference number/), 'STAR-HYD-01')
  fireEvent.change(agreement.getByLabelText(/Agreement start date/), { target: { value: '2026-11-01' } })
  fireEvent.change(agreement.getByLabelText(/Agreement expiry date/), { target: { value: '2027-10-31' } })
  for (const name of ['Cashless billing', 'Main Clinic', 'OPD consultations']) await user.click(screen.getByRole('checkbox', { name }))
}

describe('insurance while registering a clinic', () => {
  it('asks for an answer before continuing', async () => {
    const user = setup()
    registering()
    const router = renderRoute(ROUTES.registrationInsurance)
    await user.click(await screen.findByRole('button', { name: 'Continue to Review' }))
    expect(screen.getByText('Choose whether your clinic accepts insurance.')).toBeInTheDocument()
    expect(router.state.location.pathname).toBe(ROUTES.registrationInsurance)
    expect(callsTo('saveInsuranceSetup')).toEqual([])
  })

  it('saves No, continues to the review and completes the registration', async () => {
    const user = setup()
    registering()
    const router = renderRoute(ROUTES.registrationInsurance)
    await user.click(await screen.findByRole('radio', { name: /No, not at the moment/ }))
    await user.click(screen.getByRole('button', { name: 'Continue to Review' }))

    const card = await screen.findByRole('region', { name: 'Insurance' })
    expect(within(card).getByText('No')).toBeInTheDocument()
    expect(callsTo('saveInsuranceSetup')).toEqual([[{ accepts: false }]])

    await user.click(screen.getByRole('button', { name: 'Complete Registration' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(ROUTES.complete))
    expect(billingFake.config.state.organisation).toMatchObject({ status: 'active', acceptsInsurance: false })
  })

  it('saves insurers, TPAs and the agreement with its PDF, then activates it from the review', async () => {
    const user = setup()
    registering()
    const router = renderRoute(ROUTES.registrationInsurance)
    await fillAgreement(user)
    await user.upload(screen.getByLabelText(/Signed agreement/), new File(['%PDF-1.4'], 'star.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('button', { name: 'Continue to Review' }))

    const card = await screen.findByRole('region', { name: 'Insurance' })
    expect(within(card).getByText(/STAR-HYD-01/)).toBeInTheDocument()
    expect(within(card).getByText(/Main Clinic · OPD consultations/)).toBeInTheDocument()
    expect(callsTo('uploadAgreement')).toEqual([['star.pdf']])
    expect(callsTo('saveInsuranceSetup')).toEqual([[{
      accepts: true, insurers: [{ name: STAR, listed: true }], tpas: [{ name: MEDI, listed: true }],
      agreements: [{ insurer: STAR, tpa: MEDI, reference: 'STAR-HYD-01', startDate: '2026-11-01', endDate: '2027-10-31', documentId: expect.any(String) }],
      branchIds: ['b-main'], methods: ['cashless'], coverage: ['opd'],
    }]])

    await user.click(within(card).getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'Complete Registration' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(ROUTES.complete))
    expect(billingFake.config.state.agreements.map((agreement) => agreement.status)).toEqual(['active'])
  })

  it('leaves agreements as drafts unless the owner confirms them', async () => {
    const user = setup()
    registering()
    const router = renderRoute(ROUTES.registrationInsurance)
    await fillAgreement(user)
    await user.click(screen.getByRole('button', { name: 'Continue to Review' }))
    await user.click(await screen.findByRole('button', { name: 'Complete Registration' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(ROUTES.complete))
    expect(billingFake.config.state.agreements.map((agreement) => agreement.status)).toEqual(['draft'])
  })

  it('keeps the answers and shows the reason when saving fails', async () => {
    const user = setup()
    const config = registering()
    config.api.saveInsuranceSetup = async () => {
      throw new Error('Cannot reach ClinicOS. Check your connection and try again.')
    }
    renderRoute(ROUTES.registrationInsurance)
    await user.click(await screen.findByRole('radio', { name: /No, not at the moment/ }))
    await user.click(screen.getByRole('button', { name: 'Continue to Review' }))
    expect(await screen.findByText(/Cannot reach ClinicOS/)).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /No, not at the moment/ })).toHaveAttribute('aria-checked', 'true')
  })

  it('stays on the review with the reason when the registration cannot be completed', async () => {
    const user = setup()
    const config = registering()
    config.state.organisation.phone = null
    const router = renderRoute(ROUTES.registrationReview)
    await user.click(await screen.findByRole('button', { name: 'Complete Registration' }))
    expect(await screen.findByText('Finish the earlier steps first.')).toBeInTheDocument()
    expect(router.state.location.pathname).toBe(ROUTES.registrationReview)
  })
})
