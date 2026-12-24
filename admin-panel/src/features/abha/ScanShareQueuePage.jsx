import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Link } from 'react-router-dom'
import ActionButton from '../../components/workspace/ActionButton'
import { FilterTabs, RadioCard, SearchBox } from '../../components/workspace/controls'
import { Cell, Row, Table, TableFooter } from '../../components/workspace/DataTable'
import Drawer from '../../components/workspace/Drawer'
import PageIntro from '../../components/workspace/PageIntro'
import { Banner } from '../../components/workspace/RecordKit'
import StatusPill from '../../components/workspace/StatusPill'
import WorkspacePage from '../../components/workspace/WorkspacePage'
import { pathFor, ROUTES } from '../../config/routes'
import { useApiResource } from '../../hooks/useApiResource'
import { useAuth } from '../auth/context/useAuth'
import { patientsApi } from '../patients/api'
import { scanShareApi } from './abhaApi'
import { GENDER_TEXT } from './abhaRules'

const PAGE_SIZE = 25
// The queue is watched at the desk, so it refreshes on its own.
const REFRESH_MS = 20_000

const OUTCOME = {
  registered: ['New patient registered', 'brand'],
  matched: ['Returning patient', 'success'],
  address_added: ['Returning, new ABHA address', 'success'],
  held: ['Needs the desk', 'warning'],
  repeat: ['Scanned again', 'neutral'],
}
const STATUS = { waiting: ['Waiting', 'info'], held: ['Held', 'warning'], closed: ['Closed', 'neutral'] }
const time = (iso) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })
const day = (iso) => new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: 'Asia/Kolkata' })
const Pill = ({ map, value }) => {
  const [label, tone] = map[value] ?? [value, 'neutral']
  return <StatusPill tone={tone}>{label}</StatusPill>
}

// One choice, no typing: a held entry is matched to the record the desk picks (SHARE_PATIENT_PROFILE_702).
function AssignDrawer({ share, onClose, onDone }) {
  const detail = useApiResource(() => scanShareApi.detail(share.id), `share:${share.id}`)
  const mobile = detail.data?.profile?.mobile ?? ''
  const [query, setQuery] = useState('')
  const search = query.trim() || mobile
  const results = useApiResource(() => (search ? patientsApi.list({ query: search, pageSize: 10, page: 1 }) : Promise.resolve({ data: [] })), `share-assign:${search}`)
  const [picked, setPicked] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const profile = detail.data?.profile

  const assign = async () => {
    setBusy(true)
    setError(null)
    try {
      await scanShareApi.assign(share.id, picked)
      onDone()
    } catch (failure) {
      setError(failure.message)
      setBusy(false)
    }
  }

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`Token ${share.tokenNumber}`}
      title="Match to an existing record"
      description={share.heldReason ?? undefined}
      footer={
        <div className="flex justify-end gap-2">
          <ActionButton onClick={onClose} disabled={busy}>Cancel</ActionButton>
          <ActionButton variant="primary" disabled={!picked || busy} onClick={assign}>{busy ? 'Matching…' : 'Match to this record'}</ActionButton>
        </div>
      }
    >
      <div className="space-y-4 p-5">
        {profile && (
          <div className="rounded-md border border-slate-200 bg-surface-lowest p-3 text-xs">
            <p className="text-[10px] font-semibold tracking-wide text-outline uppercase">Shared by the patient</p>
            <p className="text-sm font-semibold">{profile.name ?? 'No name shared'}</p>
            <p className="text-on-surface-variant">{[GENDER_TEXT[profile.gender], profile.dateOfBirth ?? (profile.yearOfBirth && `Born ${profile.yearOfBirth}`), profile.mobile && `+91 ${profile.mobile}`].filter(Boolean).join(' · ')}</p>
            <p className="font-mono text-on-surface-variant">{[profile.abhaNumber, profile.abhaAddress].filter(Boolean).join(' · ')}</p>
          </div>
        )}
        <SearchBox value={query} onChange={setQuery} placeholder={mobile ? `Records with +91 ${mobile}; search by name or MRN to look further` : 'Search by name, mobile or MRN'} label="Search patients" />
        <fieldset className="space-y-2">
          <legend className="sr-only">Records</legend>
          {(results.data?.data ?? []).map((patient) => (
            <RadioCard
              key={patient.id}
              name="share-assign"
              value={patient.id}
              checked={picked === patient.id}
              onChange={() => setPicked(patient.id)}
              title={`${patient.fullName} · ${patient.mrn}`}
              detail={[GENDER_TEXT[patient.gender], patient.dateOfBirth, `+91 ${patient.mobile}`, patient.abhaNumber && `ABHA ${patient.abhaNumber}`].filter(Boolean).join(' · ')}
            />
          ))}
          {results.data && !(results.data.data ?? []).length && <p className="text-xs text-on-surface-variant">No records found.</p>}
        </fieldset>
        {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
      </div>
    </Drawer>
  )
}

// Patients who shared their ABHA profile at a registration counter today, with the token each was given.
export default function ScanShareQueuePage() {
  const { can } = useAuth()
  const [status, setStatus] = useState('waiting')
  const [page, setPage] = useState(1)
  const [assigning, setAssigning] = useState(null)
  const [busyId, setBusyId] = useState(null)
  const [error, setError] = useState(null)
  const list = useApiResource(() => scanShareApi.list({ status, page, pageSize: PAGE_SIZE }), `shares:${status}:${page}`)
  const { reload } = list
  useEffect(() => {
    const timer = setInterval(reload, REFRESH_MS)
    return () => clearInterval(timer)
  }, [reload])

  const close = async (id) => {
    setBusyId(id)
    setError(null)
    try {
      await scanShareApi.close(id)
      reload()
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusyId(null)
    }
  }

  const data = list.data
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1

  return (
    <WorkspacePage>
      <nav aria-label="Breadcrumb" className="mb-2 flex items-center gap-1.5 text-xs text-outline">
        <Link to={ROUTES.patients} className="hover:text-on-surface">Patients</Link>›
        <span className="font-medium text-on-surface">Scan & Share</span>
      </nav>
      <PageIntro
        title="Scan & Share queue"
        description="Patients who scanned a counter’s QR code in their ABHA app. New patients are registered from what they shared; book the visit from here."
        actions={<ActionButton icon={RefreshCw} onClick={reload}>Refresh</ActionButton>}
      />
      <div className="rounded-lg border border-slate-200 bg-white">
        <div className="border-b border-slate-200 p-4">
          <FilterTabs options={[{ id: 'waiting', label: 'Waiting' }, { id: 'held', label: 'Needs the desk' }, { id: 'closed', label: 'Closed' }]} value={status} onChange={(value) => { setStatus(value); setPage(1) }} label="Queue status" />
        </div>
        {error && <Banner tone="danger" className="m-4">{error}</Banner>}
        {!data ? (
          <p className="p-4 text-xs text-on-surface-variant">{list.error ? list.error.message : 'Loading the queue…'}</p>
        ) : (
          <>
            <Table headings={['Token', 'Counter', 'Shared', 'Patient', 'ABHA', 'Outcome', '']} minWidth={1000} empty={data.items.length ? null : status === 'held' ? 'Nothing is waiting for the desk.' : 'No one in this list.'}>
              {data.items.map((share) => (
                <Row key={share.id}>
                  <Cell><p className="font-mono text-base font-bold">{share.tokenNumber}</p></Cell>
                  <Cell>
                    <p className="text-[13px] font-semibold">{share.counter.name}</p>
                    <p className="text-xs text-on-surface-variant">{share.counter.counterId} · {share.branch.name}</p>
                  </Cell>
                  <Cell className="text-xs">{day(share.createdAt)}, {time(share.createdAt)}</Cell>
                  <Cell>
                    {share.patient ? (
                      <Link to={pathFor(ROUTES.patientHub, { patientId: share.patient.id })} className="text-[13px] font-semibold text-brand hover:underline">{share.patient.fullName}</Link>
                    ) : <span className="text-xs text-on-surface-variant">Not on a record yet</span>}
                    {share.patient && <p className="font-mono text-xs text-on-surface-variant">{share.patient.mrn}</p>}
                  </Cell>
                  <Cell>
                    <p className="font-mono text-xs">{share.abhaAddress}</p>
                    {share.abhaNumber && <p className="font-mono text-[11px] text-on-surface-variant">{share.abhaNumber}</p>}
                  </Cell>
                  <Cell>
                    <Pill map={OUTCOME} value={share.outcome} />
                    {share.status === 'held' && share.heldReason && <p className="mt-1 max-w-xs text-[11px] text-on-surface-variant">{share.heldReason}</p>}
                  </Cell>
                  <Cell className="text-right">
                    <div className="flex flex-wrap justify-end gap-2">
                      {share.status === 'held' && can('patients.edit') && <ActionButton size="sm" onClick={() => setAssigning(share)}>Match to a record</ActionButton>}
                      {share.status === 'held' && can('patients.create') && <ActionButton size="sm" to={`${ROUTES.patientNew}?fromShare=${share.id}`}>Register</ActionButton>}
                      {share.status === 'waiting' && share.patient && can('bookings.create') && <ActionButton size="sm" variant="primary" to={pathFor(ROUTES.appointmentNew, { patientId: share.patient.id })}>Book visit</ActionButton>}
                      {share.status !== 'closed' && <ActionButton size="sm" disabled={busyId === share.id} onClick={() => close(share.id)}>Close</ActionButton>}
                      {share.status === 'closed' && <Pill map={STATUS} value="closed" />}
                    </div>
                  </Cell>
                </Row>
              ))}
            </Table>
            <TableFooter summary={`${data.total} ${data.total === 1 ? 'entry' : 'entries'} · page ${page} of ${pages}`}>
              <div className="flex gap-2">
                <ActionButton size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</ActionButton>
                <ActionButton size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</ActionButton>
              </div>
            </TableFooter>
          </>
        )}
      </div>
      {assigning && <AssignDrawer share={assigning} onClose={() => setAssigning(null)} onDone={() => { setAssigning(null); reload() }} />}
    </WorkspacePage>
  )
}
