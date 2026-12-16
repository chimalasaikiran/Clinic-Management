import { useState } from 'react'
import ActionButton from '../../../components/workspace/ActionButton'
import { SearchBox } from '../../../components/workspace/controls'
import { Cell, Row, Table, TableFooter } from '../../../components/workspace/DataTable'
import Panel from '../../../components/workspace/Panel'
import { FilterField, TextLink } from '../../../components/workspace/RecordKit'
import StatusPill from '../../../components/workspace/StatusPill'
import { pathFor, ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import LoadingState from '../../patients/components/LoadingState'
import { formatDate } from '../../patients/format'
import { useLiveRefresh } from '../../workspace/useLiveRefresh'
import { insuranceApi } from '../api'
import { policyStatus } from '../claimLogic'

const PAGE_SIZE = 25
const STATES = [['', 'All current policies'], ['active', 'Active (verified and in date)'], ['pending', 'Pending verification'], ['expired', 'Expired'], ['archived', 'Archived']]

// Every patient policy of the clinic that this person may see.
export default function PolicyRegister({ insurers }) {
  const [filters, setFilters] = useState({ query: '', insurerId: '', state: '' })
  const [page, setPage] = useState(1)
  const change = (patch) => {
    setFilters((current) => ({ ...current, ...patch }))
    setPage(1)
  }
  const list = useApiResource(
    () => insuranceApi.policyRegister({ query: filters.query.trim() || undefined, insurerId: filters.insurerId || undefined, state: filters.state || undefined, page, pageSize: PAGE_SIZE }),
    `policies:${JSON.stringify(filters)}:${page}`,
  )
  useLiveRefresh(['insurance'], list.reload)
  const policies = list.data?.data ?? []
  const total = list.data?.meta.total ?? 0
  const filtered = Object.values(filters).some(Boolean)

  return (
    <Panel title="Members and policies" subtitle="Patients of this clinic with an insurance policy on their record" bodyClassName="p-0!">
      <div className="grid items-end gap-3 border-b border-slate-100 p-4 sm:grid-cols-3">
        <SearchBox label="Search members" placeholder="Patient name, ID or policy number" value={filters.query} onChange={(query) => change({ query })} />
        <FilterField label="Insurance company" value={filters.insurerId} onChange={(insurerId) => change({ insurerId })} options={[['', 'All insurance companies'], ...insurers.map((insurer) => [insurer.id, insurer.name])]} />
        <FilterField label="Policy status" value={filters.state} onChange={(state) => change({ state })} options={STATES} />
      </div>
      {list.data ? (
        <>
          <Table headings={['Patient', 'Insurance company', 'TPA', 'Policy number', 'Valid until', 'Status']} empty={policies.length === 0 && (filtered ? 'No policies match these filters.' : 'No patient has an insurance policy yet. Add one from the Insurance tab of a patient’s record.')}>
            {policies.map((policy) => {
              const status = policyStatus(policy)
              return (
                <Row key={policy.id}>
                  <Cell><TextLink to={pathFor(ROUTES.patientInsurance, { patientId: policy.patient.id })}>{policy.patient.fullName}</TextLink><span className="block text-xs text-on-surface-variant">{policy.patient.mrn}</span></Cell>
                  <Cell>{policy.insurer.name}</Cell>
                  <Cell>{policy.tpa?.name ?? 'Direct'}</Cell>
                  <Cell>{policy.policyNumber}</Cell>
                  <Cell className="whitespace-nowrap">{formatDate(policy.expiryDate)}</Cell>
                  <Cell><StatusPill tone={status.tone}>{status.label}</StatusPill></Cell>
                </Row>
              )
            })}
          </Table>
          {total > 0 && (
            <TableFooter summary={`${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, total)} of ${total} ${total === 1 ? 'policy' : 'policies'}`}>
              <div className="flex gap-2">
                <ActionButton size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</ActionButton>
                <ActionButton size="sm" disabled={page * PAGE_SIZE >= total} onClick={() => setPage(page + 1)}>Next</ActionButton>
              </div>
            </TableFooter>
          )}
        </>
      ) : <LoadingState label="Loading policies…" error={list.loading ? null : list.error} onRetry={list.reload} />}
    </Panel>
  )
}
