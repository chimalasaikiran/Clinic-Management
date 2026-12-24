import { useState } from 'react'
import ActionButton from '../../components/workspace/ActionButton'
import StatusPill from '../../components/workspace/StatusPill'
import { useApiResource } from '../../hooks/useApiResource'
import { abhaApi } from './abhaApi'
import { hiTypeLabel, hiTypeList } from './hiTypes'

const day = (value) => (value ? new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—')
const when = (value) => new Date(value).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })


const LINK_STATUS = { pending: ['Waiting for ABDM', 'info'], linked: ['Linked', 'success'], failed: ['Not linked', 'danger'] }
const CONSENT_STATUS = { granted: ['Active', 'success'], revoked: ['Revoked', 'neutral'], expired: ['Expired', 'neutral'], denied: ['Denied', 'neutral'] }

// How this patient's visits reach their ABHA app, and what was shared from them: the links, the consents ABDM sent and
// every record type disclosed under them. Read-only apart from retrying a link ABDM refused. Record contents are never
// shown here; they stay in the chart.
export default function PatientRecordSharingCard({ patientId }) {
  const links = useApiResource(() => abhaApi.sharingLinks(patientId), `abdm-links:${patientId}`)
  const sharing = useApiResource(() => abhaApi.sharing(patientId), `abdm-sharing:${patientId}`)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState(null)

  const refused = links.data?.tokens.filter((token) => token.status === 'refused') ?? []
  const linked = links.data?.links.filter((link) => link.status === 'linked').length ?? 0

  const retry = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const result = await abhaApi.retryLinks(patientId)
      setMessage(result.retried
        ? 'Linking will be tried again within a minute.'
        : `ABDM treats a repeat within a few minutes as a duplicate. Try again in ${Math.ceil(result.waitSeconds / 60)} minutes.`)
      links.reload()
    } catch (failure) {
      setMessage(failure.message)
    } finally {
      setBusy(false)
    }
  }

  const failed = links.error || sharing.error
  return (
    <section className="rounded-lg border border-slate-200 bg-white">
      <header className="flex items-center justify-between gap-2 border-b border-slate-100 px-5 py-3.5">
        <h2 className="text-sm font-semibold text-on-surface">Record sharing (ABDM)</h2>
        {links.data && <StatusPill tone={linked ? 'success' : 'neutral'}>{linked ? `${linked} visit${linked === 1 ? '' : 's'} linked` : 'Nothing linked'}</StatusPill>}
      </header>
      <div className="space-y-4 p-5 text-xs">
        {failed && (
          <p role="alert" className="text-on-surface-variant">
            Record sharing could not be loaded.{' '}
            <button type="button" onClick={() => { links.reload(); sharing.reload() }} className="font-semibold text-brand hover:underline">Try again</button>
          </p>
        )}
        {!failed && (!links.data || !sharing.data) && <p className="text-on-surface-variant">Loading record sharing…</p>}

        {refused.map((token) => (
          <div key={token.id} className="rounded-md border border-amber-200 bg-amber-50 p-3">
            <p className="font-semibold text-on-surface">ABDM refused to link visits to {token.abhaAddress}</p>
            <p className="text-on-surface-variant">{[token.errorCode, token.errorMessage].filter(Boolean).join(': ')}</p>
            <p className="mt-1 text-on-surface-variant">Check that the name, gender and year of birth on this record match the patient’s ABHA, then try again.</p>
            <ActionButton className="mt-2" size="sm" disabled={busy} onClick={retry}>{busy ? 'Retrying…' : 'Try linking again'}</ActionButton>
          </div>
        ))}
        {message && <p role="status" className="text-on-surface-variant">{message}</p>}

        {links.data && (
          <div>
            <h3 className="mb-2 font-semibold text-on-surface">Visits in the patient’s ABHA app</h3>
            {links.data.links.length === 0 ? (
              <p className="text-on-surface-variant">No visits linked yet. Signed visits are linked on their own once the patient has a verified ABHA and the branch shares records with ABDM. A patient without an ABHA can also find them from their PHR app.</p>
            ) : (
              <ul className="space-y-2">
                {links.data.links.map((link) => {
                  const [label, tone] = LINK_STATUS[link.status] ?? [link.status, 'neutral']
                  return (
                    <li key={link.id} className="flex items-start justify-between gap-3 rounded border border-slate-100 p-2">
                      <div>
                        <p className="font-semibold text-on-surface">{link.encounter.type} · {day(link.encounter.signedAt)} <span className="font-mono font-normal text-on-surface-variant">{link.encounter.reference}</span></p>
                        <p className="text-on-surface-variant">{hiTypeList(link.hiTypes)} · {link.source === 'user_initiated' ? 'linked by the patient' : 'linked by the clinic'} · {link.abhaAddress}</p>
                        {link.status === 'failed' && <p className="text-danger">{[link.errorCode, link.errorMessage].filter(Boolean).join(': ')}</p>}
                      </div>
                      <StatusPill tone={tone}>{label}</StatusPill>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )}

        {sharing.data && (
          <div>
            <h3 className="mb-2 font-semibold text-on-surface">Consents</h3>
            {sharing.data.consents.length === 0 ? (
              <p className="text-on-surface-variant">No one has asked for this patient’s records through ABDM.</p>
            ) : (
              <ul className="space-y-2">
                {sharing.data.consents.map((consent) => {
                  const [label, tone] = CONSENT_STATUS[consent.status] ?? [consent.status, 'neutral']
                  return (
                    <li key={consent.id} className="flex items-start justify-between gap-3 rounded border border-slate-100 p-2">
                      <div>
                        <p className="font-semibold text-on-surface">{consent.hiuName ?? 'Another facility'}{consent.requesterName ? ` · ${consent.requesterName}` : ''}</p>
                        <p className="text-on-surface-variant">{consent.purposeText ?? consent.purposeCode ?? 'Purpose not given'} · {hiTypeList(consent.hiTypes)}</p>
                        <p className="text-on-surface-variant">Records from {day(consent.dateFrom)} to {day(consent.dateTo)} · granted {day(consent.grantedAt)} · {consent.status === 'granted' ? `expires ${day(consent.eraseAt)}` : `ended ${day(consent.endedAt)}`}</p>
                      </div>
                      <StatusPill tone={tone}>{label}</StatusPill>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )}

        {sharing.data?.disclosures.length > 0 && (
          <details>
            <summary className="cursor-pointer font-semibold text-on-surface-variant">Records shared ({sharing.data.disclosures.length})</summary>
            <ul className="mt-2 space-y-1">
              {sharing.data.disclosures.map((disclosure) => (
                <li key={disclosure.id} className="text-on-surface-variant">
                  {when(disclosure.createdAt)} · <span className="text-on-surface">{hiTypeLabel(disclosure.hiType)}</span> from {disclosure.encounter.type} <span className="font-mono">{disclosure.encounter.reference}</span> · to {disclosure.hiuName ?? 'another facility'}
                  {disclosure.status === 'errored' && <span className="text-danger"> · not received</span>}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </section>
  )
}
