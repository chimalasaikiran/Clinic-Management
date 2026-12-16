import { Download } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import { StatTiles } from '../../../components/workspace/DataTable'
import { TextInput } from '../../../components/workspace/FormControls'
import { FilterField } from '../../../components/workspace/RecordKit'
import { ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import { useRegisterFilters } from '../../../hooks/useRegisterFilters'
import { exportCsv } from '../../../lib/exportCsv'
import { useAuth } from '../../auth/context/useAuth'
import AccessDeniedPage from '../../auth/pages/AccessDeniedPage'
import LoadingState from '../../patients/components/LoadingState'
import { localToday } from '../../patients/format'
import { useWorkspace } from '../../workspace/useWorkspace'
import { insuranceApi } from '../api'
import { rupees } from '../claimLogic'
import InsuranceFrame from '../components/InsuranceFrame'
import ReportTable from '../components/ReportTable'

const GROUPS = [['insurers', 'Claims by insurer', 'Insurer'], ['tpas', 'Claims by TPA', 'TPA'], ['branches', 'Claims by branch', 'Branch']]
const reportCsv = (report) => [
  ['Group', 'Name', 'Claims', 'Draft', 'Pending', 'Approved', 'Rejected', 'Settled', 'Requested', 'Approved amount', 'Settled amount', 'Outstanding requested', 'Outstanding approved'],
  ...GROUPS.flatMap(([key, , label]) => report[key].map(({ name, counts, amounts }) => [label, name, counts.total, counts.draft, counts.underReview, counts.approved, counts.rejected, counts.settled, amounts.requested, amounts.approvedAmount, amounts.settledAmount, amounts.outstandingRequested, amounts.outstandingApproved])),
]

export default function InsuranceReportsPage() {
  const { can } = useAuth()
  return can('reports.view') ? <ClaimReport canExport={can('reports.export')} /> : <AccessDeniedPage />
}

function ClaimReport({ canExport }) {
  const { branches } = useWorkspace()
  const filters = useRegisterFilters()
  const query = { branchId: filters.get('branch'), from: filters.get('from'), to: filters.get('to') }
  const report = useApiResource(() => insuranceApi.claimReport(query), JSON.stringify(query))
  const { data } = report

  return (
    <InsuranceFrame
      crumbs={[{ label: 'Insurance Claims', to: ROUTES.insuranceClaims }, { label: 'Reports' }]}
      title="Insurance Reports"
      description="Claims and amounts by insurer, TPA and branch, for claims created in the chosen dates."
      actions={canExport && <ActionButton icon={Download} disabled={!data?.totals.counts.total} onClick={() => exportCsv(`insurance-report-${localToday()}.csv`, reportCsv(data))}>Export CSV</ActionButton>}
    >
      <div className="mb-5 grid gap-4 sm:grid-cols-3">
        <FilterField label="Branch" value={query.branchId} onChange={(value) => filters.change('branch', value)} options={[['', 'All branches'], ...branches.map((branch) => [branch.id, branch.name])]} />
        <TextInput label="Created from" type="date" max={query.to || undefined} value={query.from} onChange={(event) => filters.change('from', event.target.value)} />
        <TextInput label="Created to" type="date" min={query.from || undefined} value={query.to} onChange={(event) => filters.change('to', event.target.value)} />
      </div>
      {!data || report.error ? <LoadingState label="Loading the report…" error={report.error} onRetry={report.reload} /> : (
        <div className="flex flex-col gap-5">
          <StatTiles
            items={[
              { label: 'Pending claims', value: data.totals.counts.underReview, hint: 'Submitted, or with a query' },
              { label: 'Approved claims', value: data.totals.counts.approved, hint: 'Waiting for settlement' },
              { label: 'Rejected claims', value: data.totals.counts.rejected },
              { label: 'Settled claims', value: data.totals.counts.settled, hint: rupees(data.totals.amounts.settledAmount) },
              { label: 'Outstanding requested', value: rupees(data.totals.amounts.outstandingRequested), hint: 'Cashless, awaiting a decision' },
              { label: 'Outstanding approved', value: rupees(data.totals.amounts.outstandingApproved), hint: 'Cashless, awaiting payment' },
            ]}
          />
          {GROUPS.map(([key, title, label]) => <ReportTable key={key} title={title} rowLabel={label} rows={data[key]} />)}
        </div>
      )}
    </InsuranceFrame>
  )
}
