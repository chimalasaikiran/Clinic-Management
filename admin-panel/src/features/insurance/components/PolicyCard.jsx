import { useState } from 'react'
import ActionButton from '../../../components/workspace/ActionButton'
import { InfoNote } from '../../../components/workspace/controls'
import DetailList from '../../../components/workspace/DetailList'
import Modal from '../../../components/workspace/Modal'
import Panel from '../../../components/workspace/Panel'
import { Banner } from '../../../components/workspace/RecordKit'
import StatusPill from '../../../components/workspace/StatusPill'
import { useApiResource } from '../../../hooks/useApiResource'
import LoadingState from '../../patients/components/LoadingState'
import { formatDate } from '../../patients/format'
import { insuranceApi } from '../api'
import { POLICY_DOCUMENTS, policyEvent, policyStatus, rupees, stamp } from '../claimLogic'
import DocumentList from './DocumentList'
import NhcxEligibility from './NhcxEligibility'

const eligibility = ({ cashless, reimbursement }) => [cashless && 'Cashless', reimbursement && 'Reimbursement'].filter(Boolean).join(' and ') || 'Not recorded'

// One policy with its documents and actions. `onChanged` is called after each saved change.
export default function PolicyCard({ policy, editable, onEdit, onChanged }) {
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const [showHistory, setShowHistory] = useState(false)
  const status = policyStatus(policy)
  const archived = Boolean(policy.archivedAt)
  const verified = policy.verification === 'verified'

  const run = async (work) => {
    setPending(true)
    setFailure('')
    try {
      await work()
      onChanged()
    } catch (failed) {
      setFailure(failed.message)
    } finally {
      setPending(false)
    }
  }
  const addDocument = async (kind, file) => {
    await insuranceApi.addPolicyDocument(policy.id, kind, file)
    onChanged()
  }
  const removeDocument = async (documentId) => {
    await insuranceApi.removePolicyDocument(policy.id, documentId)
    onChanged()
  }

  return (
    <Panel
      title={policy.insurer.name}
      subtitle={`Policy ${policy.policyNumber}${policy.tpa ? ` · ${policy.tpa.name}` : ''}`}
      action={<StatusPill tone={status.tone}>{status.label}</StatusPill>}
    >
      {policy.expired && !archived && <Banner tone="warning" className="mb-5" title={`Expired on ${formatDate(policy.expiryDate)}`}>It cannot be used for new claims. Add the renewed policy, or correct the dates.</Banner>}
      <DetailList
        items={[
          { label: 'Policyholder', value: `${policy.holderName} (${policy.relationship})` },
          { label: 'Member ID', value: policy.memberId ?? 'Not recorded' },
          { label: 'Policy period', value: `${formatDate(policy.startDate)} – ${formatDate(policy.expiryDate)}` },
          { label: 'Policy type', value: policy.policyType },
          { label: 'Sum insured', value: rupees(policy.sumInsured) },
          { label: 'Available cover', value: policy.availableCover === null ? 'Not recorded' : rupees(policy.availableCover) },
          { label: 'Eligible for', value: eligibility(policy) },
          { label: 'Verification', value: verified ? `Verified ${stamp(policy.verifiedAt)} · ${policy.verifiedBy}` : 'Pending' },
          { label: 'Added', value: `${stamp(policy.createdAt)} · ${policy.createdBy}` },
          { label: 'Last updated', value: stamp(policy.updatedAt) },
        ]}
      />
      <NhcxEligibility policy={policy} />
      <h3 className="mt-6 mb-2 text-[13px] font-semibold">Card and documents</h3>
      <DocumentList
        documents={policy.documents}
        labels={POLICY_DOCUMENTS}
        kinds={Object.entries(POLICY_DOCUMENTS)}
        urlOf={insuranceApi.policyDocumentUrl}
        empty="No card images or documents uploaded yet."
        onUpload={editable && !archived ? addDocument : undefined}
        onRemove={editable && !archived ? removeDocument : undefined}
      />
      {failure && <InfoNote tone="danger" className="mt-4"><span role="alert">{failure}</span></InfoNote>}
      <div className="mt-5 flex flex-wrap gap-2 border-t border-slate-100 pt-4">
        {editable && !archived && (
          <>
            <ActionButton size="sm" onClick={onEdit}>Edit</ActionButton>
            <ActionButton size="sm" variant={verified ? 'secondary' : 'brand'} disabled={pending} onClick={() => run(() => insuranceApi.verifyPolicy(policy.id, !verified, policy.version))}>{verified ? 'Set back to pending' : 'Mark as verified'}</ActionButton>
          </>
        )}
        {editable && <ActionButton size="sm" disabled={pending} onClick={() => run(() => insuranceApi.archivePolicy(policy.id, !archived, policy.version))}>{archived ? 'Restore' : 'Archive'}</ActionButton>}
        <ActionButton size="sm" onClick={() => setShowHistory(true)}>History</ActionButton>
      </div>
      {showHistory && <PolicyHistory policy={policy} onClose={() => setShowHistory(false)} />}
    </Panel>
  )
}

function PolicyHistory({ policy, onClose }) {
  const history = useApiResource(() => insuranceApi.policyHistory(policy.id), policy.id)
  return (
    <Modal open onClose={onClose} eyebrow={policy.insurer.name} title="Policy history">
      <div className="px-6 py-5">
        {!history.data || history.error ? <LoadingState label="Loading the history…" error={history.error} onRetry={history.reload} /> : (
          <ol className="flex flex-col gap-4 text-xs">
            {history.data.map((entry) => <li key={entry.id} className="border-l-2 border-slate-200 pl-3"><p className="font-semibold">{policyEvent(entry)}</p><p className="text-outline">{stamp(entry.at)}{entry.by ? ` · ${entry.by}` : ''}</p></li>)}
          </ol>
        )}
      </div>
    </Modal>
  )
}
