import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import { InfoNote } from '../../../components/workspace/controls'
import StatusPill from '../../../components/workspace/StatusPill'
import { useApiResource } from '../../../hooks/useApiResource'
import { useAuth } from '../../auth/context/useAuth'
import { rupees } from '../claimLogic'
import { labelOf, STEP, when } from '../nhcxLabels'
import { nhcxApi } from '../nhcxApi'

// The policy's eligibility as the insurer last reported it through NHCX. Shown only when the insurer or TPA is on
// NHCX; the answer arrives later, so it is read again on request.
export default function NhcxEligibility({ policy }) {
  const { can } = useAuth()
  const resource = useApiResource(() => nhcxApi.policy(policy.id), `nhcx-policy:${policy.id}`)
  const [changed, setChanged] = useState(null)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const view = changed ?? resource.data
  if (!view?.recipientCode) return null

  const check = async () => {
    setPending(true)
    setFailure('')
    try {
      setChanged(await nhcxApi.checkEligibility(policy.id))
    } catch (failed) {
      setFailure(failed.message)
    } finally {
      setPending(false)
    }
  }
  const reload = () => {
    setChanged(null)
    resource.reload()
  }
  const [label, tone] = view.nhcxEligibility ? labelOf(STEP, view.nhcxEligibility) : ['Not checked through NHCX', 'neutral']
  const answered = view.nhcxEligibility === 'answered'

  return (
    <div className="mt-6 rounded-md border border-slate-200 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold">Eligibility through NHCX</h3>
        <StatusPill tone={tone} dot>{label}</StatusPill>
      </div>
      {answered && (
        <p className="mt-2 text-xs text-on-surface-variant">
          {view.nhcxInforce === true ? 'The insurer reports the policy in force' : view.nhcxInforce === false ? 'The insurer reports the policy not in force' : 'The insurer did not say whether the policy is in force'}
          {view.nhcxBalance !== null ? ` · balance ${rupees(view.nhcxBalance)}` : ''} · {when(view.nhcxCheckedAt)}
        </p>
      )}
      {view.nhcxEligibilityNote && <p className="mt-1 text-xs text-on-surface-variant">{view.nhcxEligibilityNote}</p>}
      <p className="mt-2 text-[11px] text-outline">The insurer’s answer is shown as it was given; it does not mark the policy as verified.</p>
      {failure && <InfoNote tone="danger" className="mt-3"><span role="alert">{failure}</span></InfoNote>}
      <div className="mt-3 flex flex-wrap gap-2">
        {can('insurance.policies') && !policy.archivedAt && <ActionButton size="sm" disabled={pending || view.nhcxEligibility === 'sent'} onClick={check}>{pending ? 'Sending…' : 'Check eligibility'}</ActionButton>}
        {view.nhcxEligibility === 'sent' && <ActionButton size="sm" icon={RefreshCw} onClick={reload}>Look for the answer</ActionButton>}
      </div>
    </div>
  )
}
