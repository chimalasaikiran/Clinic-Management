import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { icons } from '../../../assets/icons'
import Button from '../../../components/ui/Button'
import PageHeading from '../../../components/ui/PageHeading'
import TextLink from '../../../components/ui/TextLink'
import { ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import FormMessage from '../../auth/components/FormMessage'
import { useAuth } from '../../auth/context/useAuth'
import { configApi } from '../../configuration/api'
import { CheckOption } from '../../insurance/components/InsuranceKit'
import { methodNames, serviceNames } from '../../insurance/overviewView'
import LoadingState from '../../patients/components/LoadingState'
import { formatDate } from '../../patients/format'
import OnboardingLayout from '../components/OnboardingLayout'
import { CLINIC_CLASSIFICATIONS } from '../data/clinicOptions'
import { ONBOARDING_STEPS } from '../data/onboardingSteps'

const joined = (items) => items.filter(Boolean).join(', ') || '—'

function SummaryCard({ title, editTo, rows, children }) {
  return (
    <section aria-label={title} className="rounded-xl border border-slate-200 bg-white p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-[13px] font-semibold text-slate-900">{title}</h2>
        {editTo && <TextLink tone="teal" to={editTo} className="text-xs font-semibold" aria-label={`Edit ${title.toLowerCase()}`}>Edit</TextLink>}
      </div>
      <dl className="flex flex-col gap-2.5">
        {rows.map(([label, value]) => (
          <div key={label} className="grid grid-cols-[120px_minmax(0,1fr)] gap-3 text-xs">
            <dt className="text-slate-500">{label}</dt>
            <dd className="font-medium break-words text-slate-800">{value}</dd>
          </div>
        ))}
      </dl>
      {children}
    </section>
  )
}

function Agreement({ agreement }) {
  return (
    <li className="flex flex-col gap-0.5 rounded-lg bg-slate-50 px-3 py-2.5 text-xs text-slate-600">
      <span className="font-semibold text-slate-900">{agreement.insurer.name} · {agreement.reference}</span>
      <span>{agreement.tpa?.name ?? 'Direct with insurer'} · {formatDate(agreement.startDate)} – {formatDate(agreement.endDate)}</span>
      <span>{methodNames(agreement.methods)}</span>
      <span>{agreement.branches.map((branch) => branch.name).join(', ')} · {serviceNames(agreement.coverage)}</span>
      {agreement.document && <span>Attached: {agreement.document.fileName}</span>}
    </li>
  )
}

// The last registration step: everything entered so far, read back from the saved clinic.
export default function RegistrationReviewPage() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [confirmed, setConfirmed] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const { data, error, loading, reload } = useApiResource(async () => {
    const [organisation, insurance] = await Promise.all([configApi.organisation(), configApi.insuranceOverview()])
    return { organisation, insurance }
  }, 'registration-review')

  const heading = <PageHeading title="Review and confirm" description="Check the details of your clinic, then complete the registration." />
  if (!data) {
    return (
      <OnboardingLayout step={ONBOARDING_STEPS.review} formSide="right">
        {heading}
        <div className="pt-7"><LoadingState label="Loading your clinic…" error={loading ? null : error} onRetry={reload} /></div>
      </OnboardingLayout>
    )
  }

  const { organisation, insurance } = data
  const partners = (type) => joined(insurance.partners.filter((partner) => partner.active && partner.type === type).map((partner) => partner.name))
  const drafts = insurance.agreements.filter((agreement) => agreement.status === 'draft')
  const shown = insurance.agreements.filter((agreement) => ['draft', 'active'].includes(agreement.status))

  const complete = async () => {
    setPending(true)
    setFailure('')
    try {
      if (confirmed) for (const agreement of drafts) await configApi.activateAgreement(agreement.id, agreement.version)
      await configApi.completeSetup()
      navigate(ROUTES.complete)
    } catch (failed) {
      setFailure(failed.message)
      setPending(false)
      // Some agreements may be active already, so the list is read again before another try.
      reload()
    }
  }

  return (
    <OnboardingLayout step={ONBOARDING_STEPS.review} formSide="right">
      {heading}
      <div className="flex flex-col gap-3 pt-7">
        <SummaryCard
          title="Clinic"
          rows={[
            ['Name', organisation.displayName],
            ['Facility', organisation.facilityType],
            ['Type', CLINIC_CLASSIFICATIONS.find((entry) => entry.id === organisation.classification)?.title ?? '—'],
          ]}
        />
        <SummaryCard title="Contact" editTo={ROUTES.contact} rows={[['Phone', organisation.phone ?? '—'], ['Email', organisation.email ?? '—']]} />
        <SummaryCard title="Owner" rows={[['Name', user?.fullName ?? '—'], ['Email', user?.email ?? '—']]} />
        <SummaryCard title="Branches" rows={insurance.branches.map((branch) => [branch.code, `${branch.name} · ${branch.city}, ${branch.state}`])} />
        <SummaryCard title="Services & specialties" editTo={ROUTES.specialties} rows={[['Specialties', joined(organisation.specialties)]]} />
        <SummaryCard
          title="Insurance"
          editTo={ROUTES.registrationInsurance}
          rows={insurance.acceptsInsurance ? [['Accepts insurance', 'Yes'], ['Companies', partners('insurer')], ['TPAs', partners('tpa')]] : [['Accepts insurance', insurance.acceptsInsurance === null ? 'Not answered yet' : 'No']]}
        >
          {insurance.acceptsInsurance && shown.length > 0 && <ul className="mt-3 flex flex-col gap-2">{shown.map((agreement) => <Agreement key={agreement.id} agreement={agreement} />)}</ul>}
          {insurance.acceptsInsurance && drafts.length > 0 && (
            <div className="mt-3 flex flex-col gap-1.5 border-t border-slate-100 pt-3">
              <CheckOption checked={confirmed} onChange={() => setConfirmed(!confirmed)}>I have checked the signed agreements. Activate them now.</CheckOption>
              <p className="text-[11px] text-slate-500">Without this they stay drafts, and you can activate them from Insurance Management.</p>
            </div>
          )}
        </SummaryCard>
      </div>

      <div className="flex flex-col gap-3.5 pt-7">
        <FormMessage>{failure}</FormMessage>
        <Button fullWidth disabled={pending} onClick={complete} trailing={<img src={icons.arrowRight} alt="" />}>{pending ? 'Completing…' : 'Complete Registration'}</Button>
        <div className="flex justify-center">
          <TextLink to={ROUTES.registrationInsurance} className="py-1 text-xs leading-4 font-semibold">
            <img src={icons.arrowLeft} alt="" />
            Back to insurance
          </TextLink>
        </div>
      </div>
    </OnboardingLayout>
  )
}
