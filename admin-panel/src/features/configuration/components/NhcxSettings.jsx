import { useState } from 'react'
import { Download, RefreshCw } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import { FilterTabs, InfoNote } from '../../../components/workspace/controls'
import { Cell, Row, Table } from '../../../components/workspace/DataTable'
import { TextInput } from '../../../components/workspace/FormControls'
import Modal from '../../../components/workspace/Modal'
import Panel from '../../../components/workspace/Panel'
import { Banner, KeyValue } from '../../../components/workspace/RecordKit'
import StatusPill from '../../../components/workspace/StatusPill'
import { useApiResource } from '../../../hooks/useApiResource'
import { ACTION, labelOf, MESSAGE, when } from '../../insurance/nhcxLabels'
import { nhcxApi } from '../../insurance/nhcxApi'
import LoadingState from '../../patients/components/LoadingState'

// NHCX set-up on the ABDM page: each branch's key, certificate and participant code, insurers' and TPAs' codes,
// and the log of messages exchanged. Clinic OS makes the key; the clinic registers the certificate with NHCX.
export default function NhcxSettings({ canEdit, canLog }) {
  const status = useApiResource(() => nhcxApi.status(), 'nhcx-status')
  const [dialog, setDialog] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(null)
  const data = status.data

  const run = async (id, work) => {
    setBusy(id)
    setError(null)
    try {
      await work()
      status.reload()
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusy(null)
    }
  }
  const saved = () => {
    setDialog(null)
    status.reload()
  }

  if (!data) return <Panel title="NHCX"><LoadingState label="Loading NHCX settings…" error={status.error} onRetry={status.reload} /></Panel>

  return (
    <>
      <Panel title="NHCX connection" subtitle="The National Health Claims Exchange carries eligibility checks, pre-authorisations, claims, insurers’ questions and payment notices.">
        <dl className="grid gap-4 sm:grid-cols-3">
          <KeyValue label="Exchange">{data.configured ? <StatusPill tone="success" dot>Credentials set</StatusPill> : <StatusPill tone="warning" dot>Not connected</StatusPill>}</KeyValue>
          <KeyValue label="Environment" hint={data.environment === 'production' ? 'Live NHCX' : 'NHCX sandbox: test identities only'}>{data.environment === 'production' ? 'Production' : 'Sandbox'}</KeyValue>
          <KeyValue label="Endpoint to register" hint="NHCX sends insurers’ messages here" className="break-all">{data.endpointUrl ?? '—'}</KeyValue>
        </dl>
        {!data.configured && <InfoNote tone="warning" className="mt-4">NHCX uses the server’s ABDM credentials, which are not set yet. Keys and codes can be prepared now; nothing is sent until they are.</InfoNote>}
      </Panel>
      {error && <Banner tone="danger">{error}</Banner>}
      <Panel title="Branches on NHCX" subtitle="Make a key, register its certificate with NHCX, then enter the participant code NHCX issues and check it." bodyClassName="p-0">
        <Table headings={['Branch', 'HFR facility ID', 'Participant code', 'In the NHCX registry', 'Certificate', '']} minWidth={980} empty={data.branches.length ? null : 'No branches yet.'}>
          {data.branches.map((branch) => {
            const participant = branch.participant
            return (
              <Row key={branch.id}>
                <Cell>
                  <p className="text-[13px] font-semibold text-on-surface">{branch.name}</p>
                  {branch.code && <p className="text-xs text-on-surface-variant">{branch.code}</p>}
                </Cell>
                <Cell className="font-mono text-xs">{branch.facilityId ?? <span className="font-sans text-on-surface-variant">Add the HFR ID above first</span>}</Cell>
                <Cell className="font-mono text-xs">{participant?.participantCode ?? '—'}</Cell>
                <Cell><Registry participant={participant} endpointUrl={data.endpointUrl} /></Cell>
                <Cell className="text-xs">{participant ? `Valid to ${when(participant.certificateExpiresAt).split(',')[0]}` : 'No key yet'}</Cell>
                <Cell className="text-right">
                  <div className="flex flex-wrap justify-end gap-2">
                    {participant && <ActionButton size="sm" icon={Download} onClick={() => downloadCertificate(participant)}>Certificate</ActionButton>}
                    {participant?.participantCode && <ActionButton size="sm" icon={RefreshCw} disabled={busy === branch.id} onClick={() => run(branch.id, () => nhcxApi.check(branch.id))}>Check</ActionButton>}
                    {canEdit && branch.facilityId && !participant && <ActionButton size="sm" variant="primary" disabled={busy === branch.id} onClick={() => run(branch.id, () => nhcxApi.makeKey(branch.id))}>Make key</ActionButton>}
                    {canEdit && participant && <ActionButton size="sm" onClick={() => setDialog({ type: 'code', branch })}>{participant.participantCode ? 'Change code' : 'Enter code'}</ActionButton>}
                    {canEdit && participant && <ActionButton size="sm" onClick={() => setDialog({ type: 'replace', branch })}>Replace key</ActionButton>}
                  </div>
                </Cell>
              </Row>
            )
          })}
        </Table>
      </Panel>
      <Panel title="Insurers and TPAs on NHCX" subtitle="Claims go to the TPA when it has a code, otherwise to the insurer. Without a code, claims stay manual." bodyClassName="p-0">
        <Table headings={['Name', 'Type', 'Participant code', '']} minWidth={640} empty={data.partners.length ? null : 'No insurers or TPAs yet.'}>
          {data.partners.map((partner) => (
            <Row key={partner.id} muted={!partner.active}>
              <Cell className="text-[13px] font-semibold">{partner.name}</Cell>
              <Cell className="text-xs">{partner.type === 'tpa' ? 'TPA' : 'Insurer'}</Cell>
              <Cell className="font-mono text-xs">{partner.nhcxCode ?? <span className="font-sans text-on-surface-variant">Not on NHCX</span>}</Cell>
              <Cell className="text-right">{canEdit && <ActionButton size="sm" onClick={() => setDialog({ type: 'partner', partner })}>{partner.nhcxCode ? 'Change code' : 'Add code'}</ActionButton>}</Cell>
            </Row>
          ))}
        </Table>
      </Panel>
      {canLog && <MessageLog />}

      {dialog?.type === 'code' && (
        <CodeDialog title={dialog.branch.name} eyebrow="Branch participant code" hint="As NHCX issued it when the certificate was registered, for example 1000004446@hcx. Clear it to stop sending from this branch." value={dialog.branch.participant.participantCode} onClose={() => setDialog(null)} onSave={async (code) => { await nhcxApi.setCode(dialog.branch.id, code); saved() }} />
      )}
      {dialog?.type === 'partner' && (
        <CodeDialog title={dialog.partner.name} eyebrow={dialog.partner.type === 'tpa' ? 'TPA participant code' : 'Insurer participant code'} hint="As NHCX lists it, for example 1000003538@hcx. Clear it to keep this partner’s claims manual." value={dialog.partner.nhcxCode} onClose={() => setDialog(null)} onSave={async (code) => { await nhcxApi.setPartnerCode(dialog.partner.id, code); saved() }} />
      )}
      {dialog?.type === 'replace' && <ReplaceDialog branch={dialog.branch} onClose={() => setDialog(null)} onReplaced={saved} />}
    </>
  )
}

function Registry({ participant, endpointUrl }) {
  if (!participant?.participantCode) return <StatusPill>Not registered yet</StatusPill>
  if (!participant.lastCheckedAt) return <StatusPill>Not checked yet</StatusPill>
  if (participant.lastError) return <><StatusPill tone="warning">Check failed</StatusPill><p className="mt-1 max-w-xs text-[11px] text-on-surface-variant">{participant.lastError}</p></>
  const problems = [
    participant.registryStatus && participant.registryStatus.toLowerCase() !== 'active' && `Status: ${participant.registryStatus}`,
    participant.registryCertMatches === false && 'NHCX holds a different certificate',
    endpointUrl && participant.registryEndpoint && participant.registryEndpoint.replace(/\/$/, '') !== endpointUrl.replace(/\/$/, '') && `Endpoint registered: ${participant.registryEndpoint}`,
  ].filter(Boolean)
  return (
    <>
      <StatusPill tone={problems.length ? 'warning' : 'success'} dot>{problems.length ? 'Needs attention' : 'Active, certificate matches'}</StatusPill>
      {problems.map((problem) => <p key={problem} className="mt-1 max-w-xs text-[11px] break-all text-on-surface-variant">{problem}</p>)}
      <p className="mt-1 text-[11px] text-outline">Checked {when(participant.lastCheckedAt)}</p>
    </>
  )
}

// The certificate holds only the public key; NHCX registration takes it as a PEM file or as this base64 text.
function downloadCertificate(participant) {
  const pem = atob(participant.encryptionCert)
  const url = URL.createObjectURL(new Blob([pem], { type: 'application/x-pem-file' }))
  const link = Object.assign(document.createElement('a'), { href: url, download: `nhcx-${participant.facilityId}.pem` })
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

function CodeDialog({ eyebrow, title, hint, value, onClose, onSave }) {
  const [code, setCode] = useState(value ?? '')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const save = async (event) => {
    event.preventDefault()
    setPending(true)
    setFailure('')
    try {
      await onSave(code.trim() || null)
    } catch (failed) {
      setFailure(failed.message)
      setPending(false)
    }
  }
  return (
    <Modal open onClose={onClose} eyebrow={eyebrow} title={title}>
      <form onSubmit={save} noValidate>
        <div className="flex flex-col gap-4 px-6 py-5">
          <TextInput label="NHCX participant code" value={code} onChange={(event) => setCode(event.target.value)} maxLength={80} autoComplete="off" hint={hint} />
          {failure && <InfoNote tone="danger"><span role="alert">{failure}</span></InfoNote>}
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-200 px-6 py-4">
          <ActionButton onClick={onClose}>Cancel</ActionButton>
          <ActionButton type="submit" variant="primary" disabled={pending}>{pending ? 'Saving…' : 'Save'}</ActionButton>
        </div>
      </form>
    </Modal>
  )
}

function ReplaceDialog({ branch, onClose, onReplaced }) {
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const replace = async () => {
    setPending(true)
    setFailure('')
    try {
      await nhcxApi.makeKey(branch.id, true)
      onReplaced()
    } catch (failed) {
      setFailure(failed.message)
      setPending(false)
    }
  }
  return (
    <Modal
      open onClose={onClose} eyebrow={branch.name} title="Replace this branch’s NHCX key?"
      footer={<div className="flex justify-end gap-2"><ActionButton onClick={onClose}>Keep the key</ActionButton><ActionButton variant="danger" disabled={pending} onClick={replace}>{pending ? 'Replacing…' : 'Replace key'}</ActionButton></div>}
    >
      <div className="flex flex-col gap-3 px-6 py-5 text-[13px]">
        <p>Messages insurers encrypt for the old certificate can no longer be read. Register the new certificate with NHCX straight away, then check the branch again.</p>
        {failure && <InfoNote tone="danger"><span role="alert">{failure}</span></InfoNote>}
      </div>
    </Modal>
  )
}

const LOG_TABS = [{ id: 'all', label: 'All' }, ...['failed', 'unknown', 'accepted', 'queued', 'unhandled', 'processed'].map((id) => ({ id, label: MESSAGE[id][0] }))]

function MessageLog() {
  const [status, setStatus] = useState('all')
  const list = useApiResource(() => nhcxApi.messages({ status: status === 'all' ? undefined : status, limit: 50 }), `nhcx-log-${status}`)
  const [busyId, setBusyId] = useState(null)
  const [error, setError] = useState(null)
  const act = async (id, work) => {
    setBusyId(id)
    setError(null)
    try {
      await work()
      list.reload()
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusyId(null)
    }
  }
  return (
    <Panel title="Messages on NHCX" subtitle="The latest 50 messages sent and received. Contents are never shown here." bodyClassName="p-0">
      <div className="border-b border-slate-200 p-4"><FilterTabs options={LOG_TABS} value={status} onChange={setStatus} label="Message status" /></div>
      {error && <Banner tone="danger" className="m-4">{error}</Banner>}
      {!list.data ? <div className="p-4"><LoadingState label="Loading messages…" error={list.error} onRetry={list.reload} /></div> : (
        <Table headings={['When', 'Message', 'With', 'Status', 'Error', '']} minWidth={980} empty={list.data.length ? null : 'No NHCX messages yet.'}>
          {list.data.map((message) => {
            const outgoing = message.direction === 'outgoing'
            const [label, tone] = labelOf(MESSAGE, message.status)
            return (
              <Row key={message.id}>
                <Cell className="text-xs">{when(message.createdAt)}</Cell>
                <Cell>
                  <p className="text-[13px] font-semibold">{outgoing ? 'Sent: ' : 'Received: '}{ACTION[message.action] ?? message.action}</p>
                  <p className="font-mono text-[11px] text-outline">api_call_id {message.apiCallId}</p>
                </Cell>
                <Cell className="font-mono text-xs">{outgoing ? message.recipientCode : message.senderCode}</Cell>
                <Cell><StatusPill tone={tone} dot>{label}</StatusPill>{message.attempts > 1 && <p className="mt-1 text-[11px] text-outline">{message.attempts} attempts</p>}</Cell>
                <Cell className="max-w-xs text-xs text-on-surface-variant">{message.errorMessage ? `${message.errorCode ? `${message.errorCode}: ` : ''}${message.errorMessage}` : message.httpStatus ? `HTTP ${message.httpStatus}` : '—'}</Cell>
                <Cell className="text-right">
                  <div className="flex flex-wrap justify-end gap-2">
                    {/* A claim's or policy's step is sent again from the claim or the policy. */}
                    {outgoing && message.status === 'failed' && !message.claimId && !message.policyId && <ActionButton size="sm" disabled={busyId === message.id} onClick={() => act(message.id, () => nhcxApi.retry(message.id))}>Send again</ActionButton>}
                    {outgoing && message.action !== 'status' && ['accepted', 'unknown'].includes(message.status) && <ActionButton size="sm" disabled={busyId === message.id} onClick={() => act(message.id, () => nhcxApi.statusCheck(message.id))}>Ask NHCX</ActionButton>}
                  </div>
                </Cell>
              </Row>
            )
          })}
        </Table>
      )}
    </Panel>
  )
}
