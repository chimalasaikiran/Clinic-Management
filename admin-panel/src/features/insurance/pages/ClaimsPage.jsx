import { useState } from 'react'
import { BarChart3, Download, Plus } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import { SearchBox } from '../../../components/workspace/controls'
import { StatTiles, TableFooter } from '../../../components/workspace/DataTable'
import { TextInput } from '../../../components/workspace/FormControls'
import Panel from '../../../components/workspace/Panel'
import { Banner, FilterField } from '../../../components/workspace/RecordKit'
import { ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import { useRegisterFilters } from '../../../hooks/useRegisterFilters'
import { exportCsv } from '../../../lib/exportCsv'
import { useAuth } from '../../auth/context/useAuth'
import LoadingState from '../../patients/components/LoadingState'
import { localToday } from '../../patients/format'
import { useWorkspace } from '../../workspace/useWorkspace'
import { insuranceApi } from '../api'
import { CLAIM_STATUS, claimCsv, rupees } from '../claimLogic'
import ClaimTable from '../components/ClaimTable'
import InsuranceFrame from '../components/InsuranceFrame'

const PAGE_SIZE = 25
const SORTS = [
  ['createdAt:desc', 'Newest first'],
  ['createdAt:asc', 'Oldest first'],
  ['submittedOn:desc', 'Submission date · Latest first'],
  ['submittedOn:asc', 'Submission date · Earliest first'],
  ['requestedAmount:desc', 'Requested amount · Highest first'],
  ['approvedAmount:desc', 'Approved amount · Highest first'],
  ['reference:asc', 'Claim reference'],
]
const STATUSES = [['', 'All statuses'], ['under_review', 'Under review'], ...Object.entries(CLAIM_STATUS).map(([id, { label }]) => [id, label])]
const FILTERS = ['q', 'insurer', 'tpa', 'branch', 'status', 'from', 'to']

export default function ClaimsPage() {
  const { can } = useAuth()
  const { branches } = useWorkspace()
  const filters = useRegisterFilters({ sort: SORTS[0][0] })
  const partners = useApiResource(() => insuranceApi.partners(), 'insurance-partners')
  const summary = useApiResource(() => insuranceApi.claimSummary(), 'claim-summary')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')

  const search = { query: filters.get('q').trim(), insurerId: filters.get('insurer'), tpaId: filters.get('tpa'), branchId: filters.get('branch'), status: filters.get('status'), from: filters.get('from'), to: filters.get('to') }
  const [sort, order] = filters.get('sort').split(':')
  // Any change of filter starts again from the first page.
  const key = JSON.stringify([search, sort, order])
  const [paging, setPaging] = useState({ key, page: 1 })
  const page = paging.key === key ? paging.page : 1
  const list = useApiResource(() => insuranceApi.claims({ ...search, sort, order, page, pageSize: PAGE_SIZE }), `${key}#${page}`)
  const claims = list.data?.data ?? []
  const total = list.data?.meta.total ?? 0
  const filtered = FILTERS.some((name) => filters.get(name))
  const { counts, amounts, nhcx } = summary.data ?? {}
  // How many of each the insurer confirmed through NHCX; the rest were recorded by hand from portals and letters.
  const viaNhcx = (key, hint) => (nhcx?.counts.total ? [hint, `${nhcx.counts[key]} through NHCX, ${counts[key] - nhcx.counts[key]} recorded by hand`].filter(Boolean).join(' · ') : hint)
  const choices = (type, all) => [['', all], ...(partners.data ?? []).filter((partner) => partner.type === type).map((partner) => [partner.id, partner.name])]

  const download = async () => {
    setExporting(true)
    setExportError('')
    try {
      exportCsv(`insurance-claims-${localToday()}.csv`, claimCsv(await insuranceApi.exportClaims(search)))
    } catch (failed) {
      setExportError(failed.message)
    } finally {
      setExporting(false)
    }
  }

  return (
    <InsuranceFrame
      crumbs={[{ label: 'Insurance Claims' }]}
      title="Insurance Claims"
      description="Claims your team submits to insurers and TPAs, followed here from draft to settlement."
      actions={
        <>
          {can('reports.view') && <ActionButton icon={BarChart3} to={ROUTES.insuranceReports}>Reports</ActionButton>}
          {can('reports.export') && <ActionButton icon={Download} disabled={exporting || total === 0} onClick={download}>{exporting ? 'Exporting…' : 'Export CSV'}</ActionButton>}
          {can('insurance.claims') && <ActionButton variant="primary" icon={Plus} to={ROUTES.insuranceClaimNew}>New Claim</ActionButton>}
        </>
      }
    >
      {summary.error ? <Banner tone="danger" className="mb-5" title="The claim totals could not be loaded" action={<ActionButton size="sm" onClick={summary.reload}>Try again</ActionButton>}>{summary.error.message}</Banner> : (
        <StatTiles
          className="mb-5"
          items={[
            { label: 'Total claims', value: counts?.total ?? '—' },
            { label: 'Draft', value: counts?.draft ?? '—' },
            { label: 'Submitted', value: counts?.submitted ?? '—', hint: viaNhcx('submitted') },
            { label: 'Under review', value: counts?.underReview ?? '—', hint: viaNhcx('underReview', 'Submitted, or with a query') },
            { label: 'Approved', value: counts?.approved ?? '—', hint: viaNhcx('approved') },
            { label: 'Rejected', value: counts?.rejected ?? '—', hint: viaNhcx('rejected') },
            { label: 'Settled', value: counts?.settled ?? '—', hint: viaNhcx('settled') },
            { label: 'Total outstanding', value: amounts ? rupees(amounts.outstanding) : '—', hint: 'Cashless claims not yet settled' },
          ]}
        />
      )}
      {exportError && <Banner tone="danger" className="mb-5" title="The export failed">{exportError}</Banner>}

      <Panel bodyClassName="p-0!">
        <div className="flex flex-col gap-4 border-b border-slate-100 p-5">
          <div className="flex flex-wrap items-center gap-3">
            <SearchBox value={filters.get('q')} onChange={(value) => filters.change('q', value)} label="Search claims" placeholder="Search patient, claim reference or invoice number" className="min-w-64 flex-1" />
            {filtered && <ActionButton onClick={filters.reset}>Reset filters</ActionButton>}
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <FilterField label="Insurer" value={filters.get('insurer')} onChange={(value) => filters.change('insurer', value)} options={choices('insurer', 'All insurers')} />
            <FilterField label="TPA" value={filters.get('tpa')} onChange={(value) => filters.change('tpa', value)} options={choices('tpa', 'All TPAs')} />
            <FilterField label="Branch" value={filters.get('branch')} onChange={(value) => filters.change('branch', value)} options={[['', 'All branches'], ...branches.map((branch) => [branch.id, branch.name])]} />
            <FilterField label="Status" value={filters.get('status')} onChange={(value) => filters.change('status', value)} options={STATUSES} />
            <TextInput label="Created from" type="date" max={filters.get('to') || undefined} value={filters.get('from')} onChange={(event) => filters.change('from', event.target.value)} />
            <TextInput label="Created to" type="date" min={filters.get('from') || undefined} value={filters.get('to')} onChange={(event) => filters.change('to', event.target.value)} />
            <FilterField label="Sort by" value={filters.get('sort')} onChange={(value) => filters.change('sort', value)} options={SORTS} className="lg:col-span-2" />
          </div>
        </div>
        {!list.data || list.error ? <div className="p-5"><LoadingState label="Loading claims…" error={list.error} onRetry={list.reload} /></div> : (
          <>
            <ClaimTable claims={claims} canEdit={can('insurance.claims')} state={{ search: filters.search }} empty={filtered ? 'No claims match these filters.' : 'No insurance claims yet. Create the first one from an issued invoice.'} />
            <TableFooter summary={total === 0 ? 'No claims' : `Showing ${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, total)} of ${total}`}>
              {total > PAGE_SIZE && (
                <span className="flex gap-2">
                  <ActionButton size="sm" disabled={page === 1} onClick={() => setPaging({ key, page: page - 1 })}>Previous</ActionButton>
                  <ActionButton size="sm" disabled={page * PAGE_SIZE >= total} onClick={() => setPaging({ key, page: page + 1 })}>Next</ActionButton>
                </span>
              )}
            </TableFooter>
          </>
        )}
      </Panel>
    </InsuranceFrame>
  )
}
