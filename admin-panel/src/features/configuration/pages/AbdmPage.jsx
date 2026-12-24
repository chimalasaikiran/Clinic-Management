import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import { CheckRow, FilterTabs } from '../../../components/workspace/controls'
import { Cell, Row, StatTiles, Table, TableFooter } from '../../../components/workspace/DataTable'
import Drawer from '../../../components/workspace/Drawer'
import { TextInput } from '../../../components/workspace/FormControls'
import Modal from '../../../components/workspace/Modal'
import PageIntro from '../../../components/workspace/PageIntro'
import Panel from '../../../components/workspace/Panel'
import { Banner, KeyValue } from '../../../components/workspace/RecordKit'
import StatusPill from '../../../components/workspace/StatusPill'
import { useApiResource } from '../../../hooks/useApiResource'
import { useAuth } from '../../auth/context/useAuth'
import LoadingState from '../../patients/components/LoadingState'
import { abdmApi } from '../abdmApi'
import ConfigPage from '../components/ConfigPage'
import NhcxSettings from '../components/NhcxSettings'
import ScanShareCounters from '../components/ScanShareCounters'

const PAGE_SIZE = 25

const MILESTONE_STATUS = {
  built: ['Built, not sandbox-tested', 'info'],
  sandbox_verified: ['Sandbox verified', 'brand'],
  approved: ['Approved by ABDM', 'success'],
  partial: ['Partly built', 'warning'],
  not_built: ['Not built', 'neutral'],
  not_started: ['Not started', 'neutral'],
}

const TRANSACTION_STATUS = {
  queued: ['Queued', 'neutral'],
  sending: ['Sending', 'info'],
  accepted: ['Waiting for ABDM', 'info'],
  completed: ['Completed', 'success'],
  failed: ['Failed', 'danger'],
  unknown: ['Outcome unknown', 'warning'],
  timed_out: ['No answer', 'warning'],
}

const CALLBACK_STATUS = {
  received: ['Received', 'neutral'],
  processing: ['Processing', 'info'],
  processed: ['Processed', 'success'],
  unhandled: ['Not handled yet', 'warning'],
  failed: ['Failed', 'danger'],
}

const when = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }) : '—')

function Pill({ map, status }) {
  const [label, tone] = map[status] ?? [status, 'neutral']
  return <StatusPill tone={tone} dot>{label}</StatusPill>
}

function Pager({ data, page, onPage, noun }) {
  const pages = Math.max(1, Math.ceil(data.total / data.pageSize))
  return (
    <TableFooter summary={`${data.total} ${noun}${data.total === 1 ? '' : 's'} · page ${page} of ${pages}`}>
      <div className="flex gap-2">
        <ActionButton size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</ActionButton>
        <ActionButton size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>Next</ActionButton>
      </div>
    </TableFooter>
  )
}

function PlatformPanel({ platform }) {
  return (
    <Panel title="Connection" subtitle="Set on the server by the Clinic OS operator. Clinics do not enter ABDM credentials.">
      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <KeyValue label="ABDM client">{platform.configured ? <StatusPill tone="success" dot>Credentials set</StatusPill> : <StatusPill tone="warning" dot>Not connected</StatusPill>}</KeyValue>
        <KeyValue label="Environment" hint={platform.environment === 'production' ? 'Live ABDM network' : 'ABDM sandbox: test identities only'}>{platform.environment === 'production' ? 'Production' : 'Sandbox'}</KeyValue>
        <KeyValue label="Production access" hint="Granted by ABDM after its functional tests and security audit">{platform.productionApproved ? 'Approved' : 'Not granted'}</KeyValue>
        <KeyValue label="Gateway" className="break-all">{platform.gatewayUrl}</KeyValue>
        <KeyValue label="Callback (bridge) address" hint="Registered with ABDM; ABDM sends its answers here" className="break-all">{platform.bridgeUrl ?? '—'}</KeyValue>
        <KeyValue label="Stored message encryption">{platform.encryptionReady ? 'Ready' : 'Key not set'}</KeyValue>
        <KeyValue label="Background sender">{platform.workerEnabled ? 'On' : 'Off on this server'}</KeyValue>
        <KeyValue label="Message bodies kept for">{`${platform.retentionDays} day${platform.retentionDays === 1 ? '' : 's'}`}</KeyValue>
      </dl>
    </Panel>
  )
}

function CheckResult({ result }) {
  if (!result.gateway.ok) {
    return <Banner tone="danger" title="ABDM did not accept the connection">{result.gateway.error ?? 'The check failed.'} Checked {when(result.checkedAt)}.</Banner>
  }
  const { bridge } = result
  const problems = [
    !bridge.registered && 'No callback address is registered with ABDM yet.',
    bridge.registered && !bridge.urlMatches && 'ABDM has a different callback address registered than this server’s.',
    bridge.active === false && 'ABDM reports the callback address as inactive.',
    bridge.blocklisted && 'ABDM reports the callback address as blocked.',
  ].filter(Boolean)
  return problems.length ? (
    <Banner tone="warning" title="Signed in to ABDM, but callbacks will not arrive">{problems.join(' ')} Checked {when(result.checkedAt)}.</Banner>
  ) : (
    <Banner tone="brand" title="ABDM accepted the credentials and the callback address matches">Facility link status below was read from ABDM at {when(result.checkedAt)}.</Banner>
  )
}

function Milestones({ milestones }) {
  return (
    <Panel title="What is built" subtitle="A milestone counts as sandbox verified only after its NHA test cases pass against the ABDM sandbox.">
      <ul className="divide-y divide-slate-100">
        {milestones.map((milestone) => (
          <li key={milestone.id} className="flex flex-wrap items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-semibold text-on-surface">{milestone.id === 'foundation' ? 'Foundation' : milestone.id} · {milestone.title}</p>
              <p className="mt-0.5 text-xs text-on-surface-variant">{milestone.note}</p>
            </div>
            <Pill map={MILESTONE_STATUS} status={milestone.status} />
          </li>
        ))}
      </ul>
    </Panel>
  )
}

function linkSummary(facility) {
  if (!facility.lastCheckedAt) return ['Not checked yet', 'neutral']
  if (facility.lastError) return [facility.lastError, 'warning']
  const missing = [facility.hipEnabled && !facility.linkedAsHip && 'HIP', facility.hiuEnabled && !facility.linkedAsHiu && 'HIU'].filter(Boolean)
  if (missing.length) return [`Not linked as ${missing.join(' or ')} in ABDM`, 'warning']
  if (facility.abdmActive === false) return ['Inactive in ABDM', 'warning']
  return ['Linked in ABDM', 'success']
}

function FacilityDrawer({ branch, onClose, onSaved }) {
  const facility = branch.facility
  const [facilityId, setFacilityId] = useState(facility?.facilityId ?? '')
  const [hip, setHip] = useState(facility?.hipEnabled ?? true)
  const [hiu, setHiu] = useState(facility?.hiuEnabled ?? false)
  const [template, setTemplate] = useState(facility?.linkOtpTemplateRef ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const run = async (action) => {
    setBusy(true)
    setError(null)
    try {
      onSaved(await action())
    } catch (failure) {
      setError(failure.message)
      setBusy(false)
    }
  }
  const save = (event) => {
    event.preventDefault()
    if (!facilityId.trim()) return setError('Enter the HFR facility ID.')
    if (!hip && !hiu) return setError('Choose whether this branch shares records (HIP), requests records (HIU), or both.')
    return run(() => abdmApi.saveFacility(branch.id, { facilityId: facilityId.trim(), hipEnabled: hip, hiuEnabled: hiu, linkOtpTemplateRef: template.trim() || null }))
  }

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow="ABDM facility"
      title={branch.name}
      description="The branch’s Health Facility Registry (HFR) ID, exactly as the ABDM facility portal shows it."
      footer={
        <div className="flex items-center justify-between gap-2">
          {facility ? <ActionButton variant="danger" disabled={busy} onClick={() => run(() => abdmApi.removeFacility(branch.id))}>Remove from ABDM settings</ActionButton> : <span />}
          <div className="flex gap-2">
            <ActionButton onClick={onClose} disabled={busy}>Cancel</ActionButton>
            <ActionButton variant="primary" type="submit" form="abdm-facility" disabled={busy}>{busy ? 'Saving…' : 'Save'}</ActionButton>
          </div>
        </div>
      }
    >
      <form id="abdm-facility" onSubmit={save} className="space-y-4 p-5">
        <TextInput label="HFR facility ID" required value={facilityId} onChange={(event) => setFacilityId(event.target.value)} maxLength={50} autoComplete="off" />
        <fieldset className="space-y-2">
          <legend className="mb-1 text-xs font-medium text-on-surface">Role in ABDM</legend>
          <CheckRow checked={hip} onChange={() => setHip(!hip)} label="Shares records (HIP)">
            <p className="text-[13px] font-semibold">Shares records (HIP)</p>
            <p className="text-xs text-on-surface-variant">Patients can link this branch’s visit records to their ABHA and share them with consent.</p>
          </CheckRow>
          <CheckRow checked={hiu} onChange={() => setHiu(!hiu)} label="Requests records (HIU)">
            <p className="text-[13px] font-semibold">Requests records (HIU)</p>
            <p className="text-xs text-on-surface-variant">Doctors here can ask patients for consent to see records held elsewhere.</p>
          </CheckRow>
        </fieldset>
        {hip && (
          <TextInput
            label="MSG91 template for linking codes"
            value={template}
            onChange={(event) => setTemplate(event.target.value)}
            maxLength={120}
            autoComplete="off"
            placeholder="DLT-approved MSG91 template ID"
            hint="When a patient finds their visits here from their PHR app, the code that confirms it is sent by SMS through the clinic’s MSG91 channel. The template must be DLT-approved with two variables: var1 is the code, var2 is the branch name. Leave it empty and patients can only receive visits the clinic links for them."
          />
        )}
        <p className="text-xs text-on-surface-variant">Linking the facility to Clinic OS is done on the ABDM facility portal. Use Check connection afterwards to read the link status back.</p>
        {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
      </form>
    </Drawer>
  )
}

function Facilities({ branches, canEdit, onEdit }) {
  return (
    <Panel title="Branches as ABDM facilities" subtitle="Each branch that takes part in ABDM is a facility with its own HFR ID." bodyClassName="p-0">
      <Table headings={['Branch', 'HFR facility ID', 'Role', 'Status in ABDM', 'Last checked', '']} minWidth={900} empty={branches.length ? null : 'No branches yet.'}>
        {branches.map((branch) => {
          const facility = branch.facility
          const [linkText, linkTone] = facility ? linkSummary(facility) : ['Not set up', 'neutral']
          return (
            <Row key={branch.id} muted={branch.status !== 'active'}>
              <Cell>
                <p className="text-[13px] font-semibold text-on-surface">{branch.name}</p>
                <p className="text-xs text-on-surface-variant">{[branch.code, branch.city].filter(Boolean).join(' · ')}</p>
              </Cell>
              <Cell>
                <p className="font-mono text-xs">{facility?.facilityId ?? '—'}</p>
                {facility?.abdmName && <p className="text-xs text-on-surface-variant">{facility.abdmName}</p>}
              </Cell>
              <Cell>
                <p>{facility ? [facility.hipEnabled && 'HIP', facility.hiuEnabled && 'HIU'].filter(Boolean).join(' + ') : '—'}</p>
                {facility?.hipEnabled && !facility.linkOtpTemplateRef && <p className="text-xs text-on-surface-variant">No SMS template: patient-started linking is off</p>}
              </Cell>
              <Cell><StatusPill tone={linkTone}>{linkText}</StatusPill></Cell>
              <Cell className="text-xs text-on-surface-variant">{facility ? when(facility.lastCheckedAt) : '—'}</Cell>
              <Cell className="text-right">{canEdit && <ActionButton size="sm" onClick={() => onEdit(branch)}>{facility ? 'Edit' : 'Set up'}</ActionButton>}</Cell>
            </Row>
          )
        })}
      </Table>
    </Panel>
  )
}

function Transactions({ onChanged }) {
  const [status, setStatus] = useState('all')
  const [page, setPage] = useState(1)
  const [busyId, setBusyId] = useState(null)
  const [error, setError] = useState(null)
  const list = useApiResource(() => abdmApi.transactions({ status: status === 'all' ? undefined : status, page, pageSize: PAGE_SIZE }), `abdm-tx-${status}-${page}`)
  const tabs = [{ id: 'all', label: 'All' }, ...['failed', 'unknown', 'timed_out', 'accepted', 'queued', 'completed'].map((id) => ({ id, label: TRANSACTION_STATUS[id][0] }))]

  const retry = async (id) => {
    setBusyId(id)
    setError(null)
    try {
      await abdmApi.retry(id)
      list.reload()
      onChanged()
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Panel title="Calls to ABDM" subtitle="Every request sent to ABDM. Request contents are never shown here." bodyClassName="p-0">
      <div className="border-b border-slate-200 p-4"><FilterTabs options={tabs} value={status} onChange={(value) => { setStatus(value); setPage(1) }} label="Call status" /></div>
      {error && <Banner tone="danger" className="m-4">{error}</Banner>}
      {!list.data ? <div className="p-4"><LoadingState label="Loading calls…" error={list.error} onRetry={list.reload} /></div> : (
        <>
          <Table headings={['Sent', 'Operation', 'Facility', 'Status', 'Attempts', 'Error', '']} minWidth={980} empty={list.data.items.length ? null : 'No calls to ABDM yet.'}>
            {list.data.items.map((item) => (
              <Row key={item.id}>
                <Cell className="text-xs">{when(item.createdAt)}</Cell>
                <Cell>
                  <p className="text-[13px] font-semibold">{item.operation}</p>
                  <p className="font-mono text-[11px] text-on-surface-variant">{item.method} {item.path}</p>
                  <p className="font-mono text-[11px] text-outline">REQUEST-ID {item.requestId}</p>
                </Cell>
                <Cell className="font-mono text-xs">{item.facilityId ?? '—'}</Cell>
                <Cell>
                  <Pill map={TRANSACTION_STATUS} status={item.status} />
                  {item.status === 'queued' && item.nextAttemptAt && <p className="mt-1 text-[11px] text-outline">Next try {when(item.nextAttemptAt)}</p>}
                </Cell>
                <Cell className="text-xs">{item.attempts}</Cell>
                <Cell className="max-w-xs text-xs text-on-surface-variant">{item.errorMessage ? `${item.errorCode ? `${item.errorCode}: ` : ''}${item.errorMessage}` : item.httpStatus ? `HTTP ${item.httpStatus}` : '—'}</Cell>
                <Cell className="text-right">{item.retryable && <ActionButton size="sm" icon={RefreshCw} disabled={busyId === item.id} onClick={() => retry(item.id)}>Send again</ActionButton>}</Cell>
              </Row>
            ))}
          </Table>
          <Pager data={list.data} page={page} onPage={setPage} noun="call" />
        </>
      )}
    </Panel>
  )
}

function Callbacks() {
  const [status, setStatus] = useState('all')
  const [page, setPage] = useState(1)
  const [body, setBody] = useState(null)
  const [error, setError] = useState(null)
  const list = useApiResource(() => abdmApi.callbacks({ status: status === 'all' ? undefined : status, page, pageSize: PAGE_SIZE }), `abdm-cb-${status}-${page}`)
  const tabs = [{ id: 'all', label: 'All' }, ...['unhandled', 'failed', 'processed'].map((id) => ({ id, label: CALLBACK_STATUS[id][0] }))]

  const open = async (id) => {
    setError(null)
    try {
      setBody(await abdmApi.callbackBody(id))
    } catch (failure) {
      setError(failure.message)
    }
  }

  return (
    <Panel title="Messages from ABDM" subtitle="Answers and requests ABDM sent to the callback address after passing its checks." bodyClassName="p-0">
      <div className="border-b border-slate-200 p-4"><FilterTabs options={tabs} value={status} onChange={(value) => { setStatus(value); setPage(1) }} label="Message status" /></div>
      {error && <Banner tone="danger" className="m-4">{error}</Banner>}
      {!list.data ? <div className="p-4"><LoadingState label="Loading messages…" error={list.error} onRetry={list.reload} /></div> : (
        <>
          <Table headings={['Received', 'Message', 'Facility', 'Answers', 'Status', '']} minWidth={940} empty={list.data.items.length ? null : 'No messages from ABDM yet.'}>
            {list.data.items.map((item) => (
              <Row key={item.id}>
                <Cell className="text-xs">{when(item.receivedAt)}</Cell>
                <Cell>
                  <p className="font-mono text-xs">{item.path}</p>
                  <p className="font-mono text-[11px] text-outline">REQUEST-ID {item.requestId}</p>
                </Cell>
                <Cell className="font-mono text-xs">{item.facilityId ?? '—'}</Cell>
                <Cell className="text-xs">{item.transaction?.operation ?? 'A request from ABDM'}</Cell>
                <Cell>
                  <Pill map={CALLBACK_STATUS} status={item.status} />
                  {item.errorMessage && <p className="mt-1 max-w-xs text-[11px] text-on-surface-variant">{item.errorMessage}</p>}
                </Cell>
                <Cell className="text-right">{item.bodyKept ? <ActionButton size="sm" onClick={() => open(item.id)}>View contents</ActionButton> : <span className="text-[11px] text-outline">Contents cleared</span>}</Cell>
              </Row>
            ))}
          </Table>
          <Pager data={list.data} page={page} onPage={setPage} noun="message" />
        </>
      )}
      <Modal open={Boolean(body)} onClose={() => setBody(null)} eyebrow="Message from ABDM" title={body?.path ?? ''} description="Opening a message is recorded in the audit log. It can contain personal health information." width="max-w-3xl">
        <pre className="m-6 max-h-[60vh] overflow-auto rounded-md bg-surface-low p-4 text-[11px] leading-4 whitespace-pre-wrap break-all">{body ? JSON.stringify(body.body, null, 2) : ''}</pre>
      </Modal>
    </Panel>
  )
}

export default function AbdmPage() {
  const { can } = useAuth()
  const status = useApiResource(() => abdmApi.status(), 'abdm-status')
  const [override, setOverride] = useState(null)
  const [check, setCheck] = useState(null)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState(null)
  const [editing, setEditing] = useState(null)
  const canEdit = can('settings.organisation')
  const canLog = can('abdm.manage')
  const data = override ?? status.data

  const runCheck = async () => {
    setChecking(true)
    setCheckError(null)
    try {
      const result = await abdmApi.check()
      setCheck(result)
      setOverride(result.status)
    } catch (failure) {
      setCheckError(failure.message)
    } finally {
      setChecking(false)
    }
  }
  const refresh = () => {
    setOverride(null)
    status.reload()
  }

  return (
    <ConfigPage>
      <PageIntro
        eyebrow={<span className="text-on-surface-variant">Integrations · Ayushman Bharat Digital Mission</span>}
        title="ABDM & NHCX"
        description="Which branches take part in ABDM and NHCX, whether the connections work, and every message exchanged with them."
        actions={data && <ActionButton variant="primary" icon={RefreshCw} disabled={checking} onClick={runCheck}>{checking ? 'Checking…' : 'Check connection'}</ActionButton>}
      />
      {!data ? <LoadingState label="Loading ABDM settings…" error={status.error} onRetry={status.reload} /> : (
        <div className="space-y-5">
          {!data.platform.configured && (
            <Banner tone="warning" title="ABDM is not connected on this server">
              The Clinic OS operator has not set ABDM client credentials yet. You can record each branch’s HFR facility ID now; nothing is sent to ABDM until the connection is set up.
            </Banner>
          )}
          {checkError && <Banner tone="danger">{checkError}</Banner>}
          {check && <CheckResult result={check} />}
          <PlatformPanel platform={data.platform} />
          <Facilities branches={data.branches} canEdit={canEdit} onEdit={setEditing} />
          <ScanShareCounters branches={data.branches} canEdit={canEdit} />
          <Milestones milestones={data.milestones} />
          {canLog && (
            <>
              <StatTiles
                items={[
                  { label: 'Waiting to send', value: data.counts.queued, hint: 'Queued or being sent' },
                  { label: 'Waiting for ABDM', value: data.counts.awaitingCallback, hint: 'Accepted, answer not in yet' },
                  { label: 'Need attention', value: data.counts.failed + data.counts.unknown + data.counts.timedOut, hint: 'Failed, unknown or unanswered' },
                  { label: 'Messages not handled', value: data.counts.callbacksUnhandled + data.counts.callbacksFailed, hint: 'From ABDM, not yet processed' },
                ]}
              />
              <Transactions onChanged={refresh} />
              <Callbacks />
            </>
          )}
          <NhcxSettings canEdit={canEdit} canLog={canLog} />
        </div>
      )}
      {editing && <FacilityDrawer branch={editing} onClose={() => setEditing(null)} onSaved={(next) => { setOverride(next); setEditing(null) }} />}
    </ConfigPage>
  )
}
