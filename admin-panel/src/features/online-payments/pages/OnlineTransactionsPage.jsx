import { useState } from 'react'
import { FileSpreadsheet, FileText, Settings } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import Breadcrumb from '../../../components/workspace/Breadcrumb'
import { SearchBox } from '../../../components/workspace/controls'
import { StatTiles, TableFooter } from '../../../components/workspace/DataTable'
import { TextInput } from '../../../components/workspace/FormControls'
import PageIntro from '../../../components/workspace/PageIntro'
import Panel from '../../../components/workspace/Panel'
import { Banner, FilterField } from '../../../components/workspace/RecordKit'
import WorkspacePage from '../../../components/workspace/WorkspacePage'
import { ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import { useRegisterFilters } from '../../../hooks/useRegisterFilters'
import { useAuth } from '../../auth/context/useAuth'
import { rupees } from '../../insurance/claimLogic'
import LoadingState from '../../patients/components/LoadingState'
import { useLiveRefresh } from '../../workspace/useLiveRefresh'
import { useWorkspace } from '../../workspace/useWorkspace'
import { onlinePaymentsApi } from '../api'
import Breakdown from '../components/Breakdown'
import TransactionTable from '../components/TransactionTable'
import { exportExcel, exportPdf } from '../exportTransactions'
import { methodLabel, METHODS, PAYMENT_STATUS, REFUND_FILTERS } from '../transactionView'

const PAGE_SIZE = 25
const SORTS = [['createdAt:desc', 'Newest first'], ['createdAt:asc', 'Oldest first'], ['amount:desc', 'Amount · Highest first'], ['amount:asc', 'Amount · Lowest first']]
const FILTERS = ['q', 'branch', 'method', 'status', 'refund', 'from', 'to']
const MODES = [['', 'Connected account'], ['live', 'Live payments'], ['test', 'Test payments']]

export default function OnlineTransactionsPage() {
  const { can } = useAuth()
  const { branches } = useWorkspace()
  const filters = useRegisterFilters({ sort: SORTS[0][0] })
  const [exporting, setExporting] = useState('')
  const [exportError, setExportError] = useState('')

  const scope = { query: filters.get('q').trim(), branchId: filters.get('branch'), method: filters.get('method'), from: filters.get('from'), to: filters.get('to'), mode: filters.get('mode') }
  const [sort, order] = filters.get('sort').split(':')
  const search = { ...scope, status: filters.get('status'), refund: filters.get('refund'), sort, order }
  // Any change of filter starts again from the first page.
  const key = JSON.stringify(search)
  const [paging, setPaging] = useState({ key, page: 1 })
  const page = paging.key === key ? paging.page : 1
  const list = useApiResource(() => onlinePaymentsApi.list({ ...search, page, pageSize: PAGE_SIZE }), `${key}#${page}`)
  const summary = useApiResource(() => onlinePaymentsApi.summary(scope), JSON.stringify(scope))
  useLiveRefresh(['payments'], () => {
    list.reload()
    summary.reload()
  })

  const total = list.data?.meta.total ?? 0
  const totals = summary.data
  const filtered = FILTERS.some((name) => filters.get(name))
  const show = (value) => value ?? '—'

  const download = async (kind) => {
    setExporting(kind)
    setExportError('')
    try {
      const rows = await onlinePaymentsApi.exportRows(search)
      const details = { from: search.from, to: search.to, branch: branches.find((branch) => branch.id === search.branchId)?.name, mode: list.data.meta.mode }
      await (kind === 'excel' ? exportExcel(rows) : exportPdf(rows, details))
    } catch (failed) {
      setExportError(failed.message)
    } finally {
      setExporting('')
    }
  }

  return (
    <WorkspacePage>
      <Breadcrumb items={[{ label: 'Online Transactions' }]} />
      <PageIntro
        title="Online Transactions"
        description="Payments patients make in the app through Razorpay. Money taken at the clinic is in Billing & Finance and is not counted here."
        actions={
          <>
            {can('settings.organisation') && <ActionButton icon={Settings} to={ROUTES.paymentGateway}>Payment gateway</ActionButton>}
            <ActionButton icon={FileSpreadsheet} disabled={Boolean(exporting) || total === 0} onClick={() => download('excel')}>{exporting === 'excel' ? 'Exporting…' : 'Export Excel'}</ActionButton>
            <ActionButton icon={FileText} disabled={Boolean(exporting) || total === 0} onClick={() => download('pdf')}>{exporting === 'pdf' ? 'Exporting…' : 'Export PDF'}</ActionButton>
          </>
        }
      />

      {list.data?.meta.mode === 'test' && <Banner tone="warning" className="mb-5" title="Showing test payments">These were made with Razorpay test keys. No real money moved.</Banner>}
      {totals?.needsReview > 0 && (
        <Banner tone="danger" className="mb-5" title={`${totals.needsReview} paid ${totals.needsReview === 1 ? 'visit is' : 'visits are'} cancelled`} action={<ActionButton size="sm" onClick={() => filters.change('refund', 'review')}>Show</ActionButton>}>
          The patient paid but the visit will not take place. Refund the payment or book a new visit.
        </Banner>
      )}
      {summary.error ? <Banner tone="danger" className="mb-5" title="The totals could not be loaded" action={<ActionButton size="sm" onClick={summary.reload}>Try again</ActionButton>}>{summary.error.message}</Banner> : (
        <StatTiles
          className="mb-5"
          items={[
            { label: 'Transactions', value: show(totals?.total), hint: totals?.cancelled ? `${totals.cancelled} cancelled before payment` : undefined },
            { label: 'Successful', value: show(totals?.paid) },
            { label: 'Failed', value: show(totals?.failed) },
            { label: 'Pending', value: show(totals?.pending) },
            { label: 'Amount collected', value: rupees(totals?.collected), hint: 'Verified payments only' },
            { label: 'Refunded', value: rupees(totals?.refunded) },
            { label: 'Refunds in progress', value: show(totals?.openRefunds.count), hint: totals?.openRefunds.count ? rupees(totals.openRefunds.amount) : undefined },
            { label: 'Net collected', value: rupees(totals?.net), hint: 'Collected less refunded' },
          ]}
        />
      )}
      {exportError && <Banner tone="danger" className="mb-5" title="The export failed">{exportError}</Banner>}

      <Panel bodyClassName="p-0!">
        <div className="flex flex-col gap-4 border-b border-slate-100 p-5">
          <div className="flex flex-wrap items-center gap-3">
            <SearchBox value={filters.get('q')} onChange={(value) => filters.change('q', value)} label="Search transactions" placeholder="Search patient, transaction, payment or booking ID" className="min-w-64 flex-1" />
            {filtered && <ActionButton onClick={filters.reset}>Reset filters</ActionButton>}
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <TextInput label="From" type="date" max={filters.get('to') || undefined} value={filters.get('from')} onChange={(event) => filters.change('from', event.target.value)} />
            <TextInput label="To" type="date" min={filters.get('from') || undefined} value={filters.get('to')} onChange={(event) => filters.change('to', event.target.value)} />
            <FilterField label="Branch" value={filters.get('branch')} onChange={(value) => filters.change('branch', value)} options={[['', 'All branches'], ...branches.map((branch) => [branch.id, branch.name])]} />
            <FilterField label="Payment method" value={filters.get('method')} onChange={(value) => filters.change('method', value)} options={[['', 'All methods'], ...Object.entries(METHODS)]} />
            <FilterField label="Payment status" value={filters.get('status')} onChange={(value) => filters.change('status', value)} options={[['', 'All statuses'], ...Object.entries(PAYMENT_STATUS).map(([id, { label }]) => [id, label])]} />
            <FilterField label="Refund status" value={filters.get('refund')} onChange={(value) => filters.change('refund', value)} options={REFUND_FILTERS} />
            <FilterField label="Sort by" value={filters.get('sort')} onChange={(value) => filters.change('sort', value)} options={SORTS} />
            <FilterField label="Account" value={filters.get('mode')} onChange={(value) => filters.change('mode', value)} options={MODES} />
          </div>
        </div>
        {!list.data || list.error ? <div className="p-5"><LoadingState label="Loading transactions…" error={list.error} onRetry={list.reload} /></div> : (
          <>
            <TransactionTable rows={list.data.data} can={can} state={{ search: filters.search }} empty={filtered ? 'No transactions match these filters.' : 'No online payments yet. They appear here as soon as a patient pays in the app.'} />
            <TableFooter summary={total === 0 ? 'No transactions' : `Showing ${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, total)} of ${total}`}>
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

      {totals && (
        <div className="mt-5 grid gap-5 lg:grid-cols-2">
          <Breakdown title="Collections by branch" heading="Branch" rows={totals.branches.map((row) => ({ ...row, key: row.id }))} />
          <Breakdown title="Collections by method" heading="Method" rows={totals.methods.map((row) => ({ ...row, key: row.method ?? 'unknown', name: methodLabel(row.method) }))} />
        </div>
      )}
    </WorkspacePage>
  )
}
