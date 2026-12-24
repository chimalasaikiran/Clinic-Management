import { useState } from 'react'
import { Building2 } from 'lucide-react'
import ActionButton from '../../components/workspace/ActionButton'
import { CheckRow } from '../../components/workspace/controls'
import Drawer from '../../components/workspace/Drawer'
import { SelectInput, TextInput } from '../../components/workspace/FormControls'
import StatusPill from '../../components/workspace/StatusPill'
import { useApiResource } from '../../hooks/useApiResource'
import { branchesApi } from '../patients/api'
import { abhaApi } from './abhaApi'
import { readDocument } from './fhirView'
import { HI_TYPES, hiTypeLabel, hiTypeList } from './hiTypes'

const ZONE = 'Asia/Kolkata'
const day = (value) => (value ? new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: ZONE }) : '—')
// YYYY-MM-DD in clinic time, for date inputs.
const isoDay = (date) => date.toLocaleDateString('en-CA', { timeZone: ZONE })

const REQUEST_STATUS = {
  requested: ['Sending to ABDM', 'info'],
  awaiting_patient: ['Waiting for the patient', 'warning'],
  granted: ['Approved', 'success'],
  denied: ['Denied by the patient', 'neutral'],
  revoked: ['Revoked by the patient', 'neutral'],
  expired: ['Expired', 'neutral'],
  failed: ['Not sent', 'danger'],
}
const DATA_STATUS = {
  none: ['Not asked yet', 'neutral'],
  requested: ['Waiting for records', 'info'],
  receiving: ['Receiving', 'info'],
  received: ['Received', 'success'],
  failed: ['Not received', 'danger'],
}
const ARTEFACT_ENDED = { revoked: 'Revoked by the patient', expired: 'Expired', failed: 'Could not be read' }
const KEEP_OPTIONS = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '180', label: '6 months' },
  { value: '365', label: '1 year' },
]

// Records held by other facilities, requested through ABDM with the patient's consent. The patient approves in their
// ABHA (PHR) app; what arrives is shown read-only here and erased when the consent ends.
export default function OtherFacilitiesCard({ patientId, branchId }) {
  const resource = useApiResource(() => abhaApi.otherRecords(patientId), `abdm-other-records:${patientId}`)
  const [asking, setAsking] = useState(false)
  const [opened, setOpened] = useState(null)
  const [busy, setBusy] = useState(null)
  const [message, setMessage] = useState(null)
  const data = resource.data

  const act = async (key, action, done) => {
    setBusy(key)
    setMessage(null)
    try {
      await action()
      setMessage(done)
      resource.reload()
    } catch (failure) {
      setMessage(failure.message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="rounded-lg border border-slate-200 bg-white">
      <header className="flex items-center justify-between gap-2 border-b border-slate-100 px-5 py-3.5">
        <h2 className="flex items-center gap-2 text-sm font-semibold"><Building2 className="size-4 text-brand" aria-hidden="true" />From other facilities (ABDM)</h2>
        <ActionButton size="sm" onClick={() => setAsking(true)}>Request records</ActionButton>
      </header>
      <div className="space-y-4 p-5 text-xs">
        {resource.error && (
          <p role="alert" className="text-on-surface-variant">
            Records from other facilities could not be loaded.{' '}
            <button type="button" onClick={resource.reload} className="font-semibold text-brand hover:underline">Try again</button>
          </p>
        )}
        {!resource.error && !data && <p className="text-on-surface-variant">Loading records from other facilities…</p>}
        {message && <p role="status" className="text-on-surface-variant">{message}</p>}

        {data && data.requests.length === 0 && (
          <p className="text-on-surface-variant">No records have been requested. With the patient’s consent, Clinic OS can ask ABDM for their records from other hospitals and clinics. The patient approves the request in their ABHA app.</p>
        )}

        {data?.records.length > 0 && (
          <div>
            <h3 className="mb-2 font-semibold text-on-surface">Records received</h3>
            <ul className="divide-y divide-slate-100 rounded border border-slate-100">
              {data.records.map((record) => (
                <li key={record.id} className="flex items-start justify-between gap-3 p-2">
                  <div>
                    <p className="font-semibold text-on-surface">{record.title ?? hiTypeLabel(record.hiType ?? 'Health record')} · {day(record.recordDate)}</p>
                    <p className="text-on-surface-variant">{record.hipName ?? record.hipId ?? 'Another facility'} · {record.hiType ? hiTypeLabel(record.hiType) : 'Record'} · kept until {day(record.eraseAt)}</p>
                    {record.checksumOk === false && <p className="text-danger">The facility’s checksum did not match this document.</p>}
                  </div>
                  <ActionButton size="sm" onClick={() => setOpened(record)}>Open</ActionButton>
                </li>
              ))}
            </ul>
          </div>
        )}

        {data?.requests.length > 0 && (
          <div>
            <h3 className="mb-2 font-semibold text-on-surface">Requests</h3>
            <ul className="space-y-2">
              {data.requests.map((request) => {
                const [label, tone] = REQUEST_STATUS[request.status] ?? [request.status, 'neutral']
                return (
                  <li key={request.id} className="rounded border border-slate-100 p-2">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className="font-semibold text-on-surface">{hiTypeList(request.hiTypes)}</p>
                        <p className="text-on-surface-variant">Records from {day(request.dateFrom)} to {day(request.dateTo)} · asked by {request.requestedBy?.fullName ?? request.requesterName} on {day(request.createdAt)}</p>
                        {request.status === 'failed' && <p className="text-danger">{[request.errorCode, request.errorMessage].filter(Boolean).join(': ')}</p>}
                      </div>
                      <StatusPill tone={tone}>{label}</StatusPill>
                    </div>
                    {['awaiting_patient', 'granted'].includes(request.status) && (
                      <ActionButton className="mt-2" size="sm" disabled={busy !== null} onClick={() => act(request.id, () => abhaApi.checkRequest(request.id), 'Asked ABDM for the latest. This updates within a minute.')}>
                        {busy === request.id ? 'Asking…' : 'Ask ABDM for an update'}
                      </ActionButton>
                    )}
                    {request.artefacts.length > 0 && (
                      <ul className="mt-2 space-y-1 border-t border-slate-100 pt-2">
                        {request.artefacts.map((artefact) => {
                          const [dataLabel, dataTone] = DATA_STATUS[artefact.dataStatus] ?? [artefact.dataStatus, 'neutral']
                          const ended = ARTEFACT_ENDED[artefact.status]
                          return (
                            <li key={artefact.id} className="flex flex-wrap items-start justify-between gap-2">
                              <div>
                                <p className="text-on-surface">{artefact.hipName ?? artefact.hipId ?? 'A facility'}{artefact.hiTypes.length ? ` · ${hiTypeList(artefact.hiTypes)}` : ''}</p>
                                <p className="text-on-surface-variant">
                                  {ended ?? `${artefact._count.records} record${artefact._count.records === 1 ? '' : 's'} · kept until ${day(artefact.eraseAt)}`}
                                </p>
                                {artefact.errorMessage && <p className="text-on-surface-variant">{artefact.errorMessage}</p>}
                              </div>
                              <div className="flex items-center gap-2">
                                {ended ? <StatusPill tone="neutral">{ended}</StatusPill> : <StatusPill tone={dataTone}>{dataLabel}</StatusPill>}
                                {artefact.status === 'granted' && ['failed', 'received'].includes(artefact.dataStatus) && (
                                  <ActionButton size="sm" disabled={busy !== null} onClick={() => act(artefact.id, () => abhaApi.refetchRecords(artefact.id), 'Asked the facility for the records again.')}>
                                    {busy === artefact.id ? 'Asking…' : 'Ask again'}
                                  </ActionButton>
                                )}
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </div>

      {asking && (
        <RequestDrawer
          patientId={patientId}
          branchId={branchId}
          onClose={() => setAsking(false)}
          onSent={() => {
            setAsking(false)
            setMessage('Request sent to ABDM. The patient approves it in their ABHA app; records arrive here once they do.')
            resource.reload()
          }}
        />
      )}
      {opened && <RecordDrawer record={opened} onClose={() => setOpened(null)} />}
    </section>
  )
}

function RequestDrawer({ patientId, branchId, onClose, onSent }) {
  const branches = useApiResource(() => branchesApi.list(), 'branches').data ?? []
  // Fixed when the drawer opens, so the form's limits do not move while it is filled in.
  const [today] = useState(() => new Date())
  const [branch, setBranch] = useState(branchId ?? '')
  const [types, setTypes] = useState(['OPConsultation', 'Prescription', 'DiagnosticReport', 'DischargeSummary'])
  const [from, setFrom] = useState(isoDay(new Date(today.getTime() - 2 * 365 * 24 * 60 * 60_000)))
  const [to, setTo] = useState(isoDay(today))
  const [keep, setKeep] = useState('30')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const chosenBranch = branch || branches[0]?.id || ''

  const toggle = (type) => setTypes((current) => (current.includes(type) ? current.filter((entry) => entry !== type) : [...current, type]))
  const submit = async (event) => {
    event.preventDefault()
    if (!types.length) return setError('Choose at least one record type.')
    if (!from || !to || from > to) return setError('The start date must be on or before the end date.')
    if (to > isoDay(today)) return setError('The end date cannot be in the future.')
    setBusy(true)
    setError(null)
    try {
      await abhaApi.requestRecords(patientId, { branchId: chosenBranch, hiTypes: HI_TYPES.filter((type) => types.includes(type)), dateFrom: from, dateTo: to, keepDays: Number(keep) })
      onSent()
    } catch (failure) {
      setError(failure.message)
      setBusy(false)
    }
  }

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow="ABDM"
      title="Request records from other facilities"
      description="ABDM asks the patient for consent in their ABHA app. Only what they approve is shared, and it is erased when the consent ends."
      footer={
        <div className="flex justify-end gap-2">
          <ActionButton onClick={onClose} disabled={busy}>Cancel</ActionButton>
          <ActionButton variant="primary" type="submit" form="abdm-record-request" disabled={busy || !chosenBranch}>{busy ? 'Sending…' : 'Send request'}</ActionButton>
        </div>
      }
    >
      <form id="abdm-record-request" onSubmit={submit} className="space-y-4 p-5">
        <SelectInput label="Requesting branch" value={chosenBranch} onChange={(event) => setBranch(event.target.value)} options={branches.map((entry) => ({ value: entry.id, label: entry.name }))} />
        <fieldset className="space-y-2">
          <legend className="mb-1 text-xs font-medium text-on-surface">Record types</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {HI_TYPES.map((type) => (
              <CheckRow key={type} checked={types.includes(type)} onChange={() => toggle(type)} label={hiTypeLabel(type)}>
                <p className="text-[13px] font-semibold">{hiTypeLabel(type)}</p>
              </CheckRow>
            ))}
          </div>
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-2">
          <TextInput type="date" label="Records from" value={from} max={to} onChange={(event) => setFrom(event.target.value)} />
          <TextInput type="date" label="Records to" value={to} max={isoDay(today)} onChange={(event) => setTo(event.target.value)} />
        </div>
        <SelectInput label="Keep the records for" value={keep} onChange={(event) => setKeep(event.target.value)} options={KEEP_OPTIONS} hint="They are erased after this, or sooner if the patient revokes consent." />
        <p className="text-xs text-on-surface-variant">The request goes out in your name with your medical council registration number, for care management.</p>
        {error && <p role="alert" className="text-xs font-medium text-danger">{error}</p>}
      </form>
    </Drawer>
  )
}

function RecordDrawer({ record, onClose }) {
  const { data, error } = useApiResource(() => abhaApi.openRecord(record.id), `abdm-record:${record.id}`)
  const doc = data?.bundle ? readDocument(data.bundle) : null

  return (
    <Drawer open onClose={onClose} eyebrow={record.hipName ?? 'Another facility'} title={record.title ?? hiTypeLabel(record.hiType ?? 'Health record')} description={`Received through ABDM. Read-only; kept until ${day(record.eraseAt)}.`} width="max-w-2xl">
      <div className="space-y-4 p-5 text-xs">
        {error && <p role="alert" className="text-danger">{error.message ?? 'This record could not be opened.'}</p>}
        {!error && !doc && <p className="text-on-surface-variant">Opening the record…</p>}
        {doc && (
          <>
            <p className="text-on-surface-variant">{[day(doc.date), doc.author, doc.organisation].filter(Boolean).join(' · ')}</p>
            {doc.sections.length === 0 && <p className="text-on-surface-variant">This document has no readable sections.</p>}
            {doc.sections.map((section, index) => (
              <section key={`${section.title}-${index}`}>
                <h3 className="mb-1 text-[13px] font-semibold text-on-surface">{section.title}</h3>
                <ul className="list-disc space-y-0.5 pl-5 text-on-surface">
                  {section.lines.map((line, lineIndex) => <li key={lineIndex} className="whitespace-pre-line">{line}</li>)}
                </ul>
              </section>
            ))}
          </>
        )}
      </div>
    </Drawer>
  )
}
