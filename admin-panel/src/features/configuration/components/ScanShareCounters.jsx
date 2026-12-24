import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { Plus, QrCode } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import { Toggle } from '../../../components/workspace/controls'
import { Cell, Row, Table } from '../../../components/workspace/DataTable'
import Drawer from '../../../components/workspace/Drawer'
import { SelectInput, TextInput } from '../../../components/workspace/FormControls'
import Modal from '../../../components/workspace/Modal'
import Panel from '../../../components/workspace/Panel'
import { Banner } from '../../../components/workspace/RecordKit'
import StatusPill from '../../../components/workspace/StatusPill'
import { useApiResource } from '../../../hooks/useApiResource'
import { scanShareApi } from '../../abha/abhaApi'
import LoadingState from '../../patients/components/LoadingState'

const isCounterId = (value) => /^[A-Za-z0-9]{1,20}$/.test(value)

function CounterDrawer({ counter, branches, onClose, onSaved }) {
  const hipBranches = branches.filter((branch) => branch.facility?.hipEnabled)
  const [branchId, setBranchId] = useState(counter?.branch.id ?? hipBranches[0]?.id ?? '')
  const [counterId, setCounterId] = useState(counter?.counterId ?? '')
  const [name, setName] = useState(counter?.name ?? '')
  const [active, setActive] = useState(counter?.active ?? true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const save = async (event) => {
    event.preventDefault()
    setError(null)
    if (!counter && !isCounterId(counterId)) return setError('A counter id is 1 to 20 letters and digits, for example OPD1.')
    if (!name.trim()) return setError('Name the counter.')
    setBusy(true)
    try {
      onSaved(counter ? await scanShareApi.updateCounter(counter.id, { name: name.trim(), active }) : await scanShareApi.addCounter({ branchId, counterId, name: name.trim() }))
    } catch (failure) {
      setError(failure.message)
      setBusy(false)
    }
  }

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow="Scan & Share counter"
      title={counter ? `${counter.counterId} · ${counter.branch.name}` : 'Add a counter'}
      description="Patients scan the counter’s QR code in their ABHA app to share their profile and get a token."
      footer={
        <div className="flex justify-end gap-2">
          <ActionButton onClick={onClose} disabled={busy}>Cancel</ActionButton>
          <ActionButton variant="primary" type="submit" form="scan-share-counter" disabled={busy}>{busy ? 'Saving…' : 'Save'}</ActionButton>
        </div>
      }
    >
      <form id="scan-share-counter" onSubmit={save} className="space-y-4 p-5">
        {counter ? (
          <p className="text-xs text-on-surface-variant">The counter id is printed in the QR code and does not change. A new id needs a new printed code.</p>
        ) : (
          <>
            <SelectInput label="Branch" required value={branchId} onChange={(event) => setBranchId(event.target.value)} options={hipBranches.map((branch) => ({ value: branch.id, label: branch.name }))} placeholder="Select" />
            <TextInput label="Counter id" required value={counterId} onChange={(event) => setCounterId(event.target.value.trim())} maxLength={20} hint="Letters and digits, for example OPD1" autoComplete="off" />
          </>
        )}
        <TextInput label="Name" required value={name} onChange={(event) => setName(event.target.value)} maxLength={80} placeholder="OPD registration desk" />
        {counter && (
          <div className="flex items-center justify-between gap-3 rounded-md border border-slate-200 p-3">
            <div>
              <p className="text-[13px] font-semibold">In use</p>
              <p className="text-xs text-on-surface-variant">A scan at a counter not in use is refused and the patient is asked to come to the desk.</p>
            </div>
            <Toggle checked={active} onChange={setActive} label="Counter in use" />
          </div>
        )}
        {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
      </form>
    </Drawer>
  )
}

function QrModal({ counter, onClose }) {
  const [image, setImage] = useState(null)
  useEffect(() => {
    let current = true
    QRCode.toDataURL(counter.qrUrl, { margin: 2, width: 480, errorCorrectionLevel: 'M' }).then((url) => current && setImage(url))
    return () => {
      current = false
    }
  }, [counter.qrUrl])
  return (
    <Modal open onClose={onClose} eyebrow="Scan & Share" title={`${counter.name} · ${counter.counterId}`} description={`${counter.branch.name}. Print this code and place it at the counter.`}>
      <div className="flex flex-col items-center gap-3 p-6">
        {image ? <img src={image} alt={`QR code for counter ${counter.counterId}`} className="size-64" /> : <p className="text-xs text-on-surface-variant">Drawing the code…</p>}
        <p className="font-mono text-[11px] break-all text-on-surface-variant">{counter.qrUrl}</p>
        {image && <a href={image} download={`scan-share-${counter.counterId}.png`} className="inline-flex items-center rounded border border-black bg-black px-3.5 py-2 text-[13px] font-medium text-white hover:bg-slate-800">Download PNG</a>}
      </div>
    </Modal>
  )
}

// The registration counters where patients scan and share their ABHA profile (ABDM M1 Scan & Share).
export default function ScanShareCounters({ branches, canEdit }) {
  const list = useApiResource(() => scanShareApi.counters(), 'abdm-counters')
  const [override, setOverride] = useState(null)
  const [editing, setEditing] = useState(null)
  const [qr, setQr] = useState(null)
  const counters = override ?? list.data
  const hasHip = branches.some((branch) => branch.facility?.hipEnabled)

  return (
    <Panel
      title="Scan & Share counters"
      subtitle="Each registration desk gets a QR code. A patient who scans it in their ABHA app is registered or matched, and gets a token."
      bodyClassName="p-0"
      action={canEdit && hasHip && <ActionButton size="sm" icon={Plus} onClick={() => setEditing('new')}>Add counter</ActionButton>}
    >
      {!hasHip && <Banner tone="neutral" className="m-4">Set a branch up as an ABDM facility that shares records (HIP) to add counters there.</Banner>}
      {!counters ? <div className="p-4"><LoadingState label="Loading counters…" error={list.error} onRetry={list.reload} /></div> : (
        <Table headings={['Counter', 'Branch', 'Status', 'QR code', '']} minWidth={760} empty={counters.length ? null : 'No counters yet.'}>
          {counters.map((counter) => (
            <Row key={counter.id} muted={!counter.active}>
              <Cell>
                <p className="text-[13px] font-semibold">{counter.name}</p>
                <p className="font-mono text-xs text-on-surface-variant">{counter.counterId}</p>
              </Cell>
              <Cell>{counter.branch.name}</Cell>
              <Cell><StatusPill tone={counter.active ? 'success' : 'neutral'} dot>{counter.active ? 'In use' : 'Not in use'}</StatusPill></Cell>
              <Cell>
                {counter.qrUrl ? (
                  <ActionButton size="sm" icon={QrCode} onClick={() => setQr(counter)}>Show QR code</ActionButton>
                ) : (
                  <span className="text-xs text-on-surface-variant">{counter.facilityId ? 'The PHR address for this environment is not set on the server.' : 'The branch is no longer a HIP facility.'}</span>
                )}
              </Cell>
              <Cell className="text-right">{canEdit && <ActionButton size="sm" onClick={() => setEditing(counter)}>Edit</ActionButton>}</Cell>
            </Row>
          ))}
        </Table>
      )}
      {editing && <CounterDrawer counter={editing === 'new' ? null : editing} branches={branches} onClose={() => setEditing(null)} onSaved={(next) => { setOverride(next); setEditing(null) }} />}
      {qr && <QrModal counter={qr} onClose={() => setQr(null)} />}
    </Panel>
  )
}
