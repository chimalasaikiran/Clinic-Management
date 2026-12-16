import { ShieldCheck } from 'lucide-react'
import ActionButton from '../../../../components/workspace/ActionButton'
import { StatTiles } from '../../../../components/workspace/DataTable'
import { CardLink, SectionCard } from '../../../../components/workspace/SectionCard'
import { ROUTES } from '../../../../config/routes'
import ProviderTable from '../../../insurance/components/ProviderTable'
import { insuranceTiles, providerRows } from '../../../insurance/overviewView'
import { useInsuranceOverview } from '../../../insurance/useInsuranceOverview'
import LoadingState from '../../../patients/components/LoadingState'

// The clinic's insurance setup and members, for administrators. `tick` reloads it with the rest of the dashboard.
export default function InsuranceOverview({ tick }) {
  const { data: overview, error, loading, reload } = useInsuranceOverview(tick)

  return (
    <SectionCard aria-labelledby="insurance-overview" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-slate-100 pb-[13px]">
        <div className="flex flex-col gap-0.5">
          <h2 id="insurance-overview" className="flex items-center gap-2 font-sans text-base leading-6 font-semibold tracking-[-0.4px] text-slate-900">
            <ShieldCheck className="size-4 text-brand" aria-hidden="true" />
            Insurance overview
          </h2>
          <p className="text-xs leading-4 text-slate-500">Insurers, agreements and insured patients across the whole clinic</p>
        </div>
        <CardLink to={ROUTES.insurance}>Manage insurance</CardLink>
      </div>

      {overview ? (
        <>
          <StatTiles items={insuranceTiles(overview)} />
          {overview.acceptsInsurance ? (
            <div className="-mx-[21px] border-t border-slate-100"><ProviderTable rows={providerRows(overview)} /></div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-slate-200 bg-surface-lowest p-4">
              <p className="text-xs leading-5 text-slate-600">{overview.acceptsInsurance === null ? 'This clinic has not configured insurance yet.' : 'This clinic does not accept insurance.'} Add insurers and agreements to cover insured patients.</p>
              <ActionButton variant="primary" to={ROUTES.insuranceConfigure}>Configure Insurance</ActionButton>
            </div>
          )}
        </>
      ) : <LoadingState label="Loading insurance…" error={loading ? null : error} onRetry={reload} />}
    </SectionCard>
  )
}
