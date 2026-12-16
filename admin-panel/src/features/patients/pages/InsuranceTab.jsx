import { useState } from 'react'
import { Plus, ShieldCheck } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import Panel from '../../../components/workspace/Panel'
import { Banner } from '../../../components/workspace/RecordKit'
import { ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import { useAuth } from '../../auth/context/useAuth'
import { insuranceApi } from '../../insurance/api'
import ClaimTable from '../../insurance/components/ClaimTable'
import PolicyCard from '../../insurance/components/PolicyCard'
import PolicyDrawer from '../../insurance/components/PolicyDrawer'
import EmptyState from '../components/EmptyState'
import LoadingState from '../components/LoadingState'
import { usePatient } from '../context/usePatient'

// The patient's insurance policies and the claims made with them.
export default function InsuranceTab() {
  const { patient, patientId } = usePatient()
  const { can } = useAuth()
  const policies = useApiResource(() => insuranceApi.policies(patientId), patientId)
  const claims = useApiResource(() => insuranceApi.claims({ patientId, pageSize: 50 }), patientId)
  const [drawer, setDrawer] = useState(null)
  const [showArchived, setShowArchived] = useState(false)
  const [notice, setNotice] = useState('')
  const editable = can('insurance.policies')
  const add = editable && <ActionButton variant="primary" icon={Plus} onClick={() => setDrawer({})}>Add policy</ActionButton>

  if (!policies.data || policies.error) return <LoadingState label="Loading insurance policies…" error={policies.error} onRetry={policies.reload} />

  const current = policies.data.filter((policy) => !policy.archivedAt)
  const archived = policies.data.filter((policy) => policy.archivedAt)
  const changed = (message = '') => {
    setDrawer(null)
    setNotice(message)
    policies.reload()
  }
  const card = (policy) => <PolicyCard key={policy.id} policy={policy} editable={editable} onEdit={() => setDrawer({ policy })} onChanged={() => changed()} />

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">Insurance policies</h2>
        {current.length > 0 && add}
      </div>
      {notice && <Banner tone="brand">{notice}</Banner>}
      {current.length === 0 ? (
        <EmptyState icon={ShieldCheck} title="No insurance policy" action={add}>{editable ? 'Add the patient’s policy to create insurance claims for their invoices.' : 'No policy has been recorded for this patient.'}</EmptyState>
      ) : <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">{current.map(card)}</div>}
      {archived.length > 0 && (
        <>
          <button type="button" aria-expanded={showArchived} onClick={() => setShowArchived((shown) => !shown)} className="self-start text-xs font-semibold text-brand hover:underline">{showArchived ? 'Hide' : 'Show'} archived policies ({archived.length})</button>
          {showArchived && <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">{archived.map(card)}</div>}
        </>
      )}

      <Panel title="Insurance claims" bodyClassName="p-0!" action={can('insurance.claims') && current.length > 0 && <ActionButton size="sm" to={`${ROUTES.insuranceClaimNew}?patient=${patientId}`}>New claim</ActionButton>}>
        {!claims.data || claims.error ? <div className="p-5"><LoadingState label="Loading claims…" error={claims.error} onRetry={claims.reload} /></div> : <ClaimTable claims={claims.data.data} canEdit={can('insurance.claims')} empty="No claims for this patient yet." />}
      </Panel>

      {drawer && <PolicyDrawer patient={patient} policy={drawer.policy} onClose={() => setDrawer(null)} onSaved={() => changed(drawer.policy ? 'Policy updated.' : 'Policy added. Upload the insurance card, then verify the policy with the insurer.')} />}
    </div>
  )
}
