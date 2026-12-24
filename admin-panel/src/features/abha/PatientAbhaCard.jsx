import { useState } from 'react'
import ActionButton from '../../components/workspace/ActionButton'
import { TextInput } from '../../components/workspace/FormControls'
import Modal from '../../components/workspace/Modal'
import StatusPill from '../../components/workspace/StatusPill'
import { useApiResource } from '../../hooks/useApiResource'
import { useAuth } from '../auth/context/useAuth'
import { abhaApi } from './abhaApi'
import AbhaJourney from './AbhaJourney'
import { sourceText } from './abhaRules'

const when = (value) => new Date(value).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

// The patient's verified ABHA on their overview: the current link, its history, the enrolment consents recorded, and
// the way to create, verify, link or unlink one.
export default function PatientAbhaCard({ record, onChanged }) {
  const { can } = useAuth()
  const { data, error, reload } = useApiResource(() => abhaApi.forPatient(record.id), `abha-patient:${record.id}`)
  const [journey, setJourney] = useState(false)
  const [unlinking, setUnlinking] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState(null)
  const canAct = can('patients.create') || can('patients.edit')
  const current = data?.current

  const unlink = async (event) => {
    event.preventDefault()
    setBusy(true)
    setMessage(null)
    try {
      await abhaApi.unlink(record.id, reason.trim())
      setUnlinking(false)
      setReason('')
      reload()
      onChanged?.()
    } catch (failure) {
      setMessage(failure.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="rounded-lg border border-slate-200 bg-white">
      <header className="flex items-center justify-between gap-2 border-b border-slate-100 px-5 py-3.5">
        <h2 className="text-sm font-semibold text-on-surface">ABHA (ABDM)</h2>
        {data && <StatusPill tone={current ? 'success' : data.unverifiedNumber ? 'warning' : 'neutral'}>{current ? 'Verified' : data.unverifiedNumber ? 'Not verified' : 'Not linked'}</StatusPill>}
      </header>
      <div className="space-y-3 p-5 text-xs">
        {error && (
          <p role="alert" className="text-on-surface-variant">
            ABHA details could not be loaded. <button type="button" onClick={reload} className="font-semibold text-brand hover:underline">Try again</button>
          </p>
        )}
        {!data && !error && <p className="text-on-surface-variant">Loading ABHA…</p>}
        {current && (
          <div className="rounded-md border border-slate-200 bg-surface-lowest p-3">
            <p className="font-mono text-sm font-semibold text-on-surface">{current.abhaNumber}</p>
            <p className="text-on-surface">{current.abhaAddress ?? 'No ABHA address'}</p>
            {current.addresses.length > 1 && <p className="text-on-surface-variant">Also: {current.addresses.filter((address) => address !== current.abhaAddress).join(', ')}</p>}
            <p className="mt-1 text-on-surface-variant">{sourceText(current.source)} · {when(current.linkedAt)}{current.linkedBy ? ` by ${current.linkedBy.fullName}` : ''}</p>
            {current.kycVerified === false && <p className="mt-1 text-amber-700">Not KYC verified</p>}
          </div>
        )}
        {data?.unverifiedNumber && <p className="text-on-surface-variant">ABHA number <span className="font-mono text-on-surface">{data.unverifiedNumber}</span> was typed on this record and has not been verified with ABDM.</p>}
        {data && !current && !data.unverifiedNumber && <p className="text-on-surface-variant">No ABHA is linked to this record.</p>}
        {data?.history.length > 0 && (
          <details>
            <summary className="cursor-pointer font-semibold text-on-surface-variant">Earlier links ({data.history.length})</summary>
            <ul className="mt-2 space-y-2">
              {data.history.map((link) => (
                <li key={link.id} className="rounded border border-slate-100 p-2">
                  <span className="font-mono">{link.abhaNumber}</span> · unlinked {when(link.unlinkedAt)}{link.unlinkedBy ? ` by ${link.unlinkedBy.fullName}` : ''}
                  <br /><span className="text-on-surface-variant">{link.unlinkReason}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
        {data?.consents.length > 0 && <p className="text-on-surface-variant">ABHA enrolment consent recorded {when(data.consents[0].agreedAt)} by {data.consents[0].workerName}.</p>}
        {message && <p role="alert" className="text-danger">{message}</p>}
        {data && canAct && (
          <div className="flex flex-wrap gap-2">
            {!current && <ActionButton variant="soft" size="sm" onClick={() => setJourney(true)}>{data.unverifiedNumber ? 'Verify ABHA' : 'Create or verify ABHA'}</ActionButton>}
            {current && <ActionButton size="sm" onClick={() => setJourney(true)}>Verify again</ActionButton>}
            {current && can('patients.edit') && <ActionButton variant="danger" size="sm" onClick={() => setUnlinking(true)}>Unlink</ActionButton>}
          </div>
        )}
      </div>

      {journey && (
        <AbhaJourney
          patient={record}
          onClose={() => setJourney(false)}
          onLinked={() => {
            setJourney(false)
            reload()
            onChanged?.()
          }}
        />
      )}
      <Modal
        open={unlinking}
        onClose={() => setUnlinking(false)}
        eyebrow="ABHA"
        title="Unlink this ABHA?"
        description="The link is kept in this record’s history with your reason. The ABHA itself is not changed."
        footer={
          <div className="flex justify-end gap-2">
            <ActionButton onClick={() => setUnlinking(false)} disabled={busy}>Keep linked</ActionButton>
            <ActionButton variant="danger" type="submit" form="abha-unlink" disabled={busy || reason.trim().length < 3}>{busy ? 'Unlinking…' : 'Unlink'}</ActionButton>
          </div>
        }
      >
        <form id="abha-unlink" onSubmit={unlink} className="p-6">
          <TextInput label="Reason" required value={reason} onChange={(event) => setReason(event.target.value)} maxLength={240} placeholder="For example: linked to the wrong family member" />
          {message && <p role="alert" className="mt-2 text-xs text-danger">{message}</p>}
        </form>
      </Modal>
    </section>
  )
}
