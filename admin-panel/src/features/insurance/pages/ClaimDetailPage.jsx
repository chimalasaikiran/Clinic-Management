import { useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import ActionButton from '../../../components/workspace/ActionButton'
import { InfoNote } from '../../../components/workspace/controls'
import DetailList from '../../../components/workspace/DetailList'
import Modal from '../../../components/workspace/Modal'
import Panel from '../../../components/workspace/Panel'
import { Banner } from '../../../components/workspace/RecordKit'
import StatusPill from '../../../components/workspace/StatusPill'
import { canOpen } from '../../../config/access'
import { pathFor, ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import { useAuth } from '../../auth/context/useAuth'
import LoadingState from '../../patients/components/LoadingState'
import { formatDate } from '../../patients/format'
import { insuranceApi } from '../api'
import { AGREEMENT_STATUS, CLAIM_DOCUMENTS, CLAIM_STATUS, METHODS, POLICY_DOCUMENTS, rupees, stamp, TREATMENT_DOCUMENTS } from '../claimLogic'
import ClaimReferencesDialog from '../components/ClaimReferencesDialog'
import ClaimStatusDialog from '../components/ClaimStatusDialog'
import DocumentList from '../components/DocumentList'
import InsuranceFrame from '../components/InsuranceFrame'
import NhcxClaimPanel from '../components/NhcxClaimPanel'

const VARIANTS = { approved: 'primary', submitted: 'primary', settled: 'primary', rejected: 'danger' }
const day = (iso) => (iso ? formatDate(iso) : '—')
const LinkTo = ({ to, children }) => <Link to={to} className="font-semibold text-brand hover:underline">{children}</Link>

export default function ClaimDetailPage() {
  const { claimId } = useParams()
  const { can } = useAuth()
  const navigate = useNavigate()
  const { state } = useLocation()
  const resource = useApiResource(() => insuranceApi.claim(claimId), claimId)
  // Each change returns the updated claim, shown at once without loading the page again.
  const [changed, setChanged] = useState(null)
  const [dialog, setDialog] = useState(null)
  const [notice, setNotice] = useState(state?.notice ?? '')
  const claim = changed?.id === claimId ? changed : resource.data
  const list = `${ROUTES.insuranceClaims}${state?.search ?? ''}`
  const crumbs = [{ label: 'Insurance Claims', to: list }, { label: claim?.reference ?? 'Claim' }]

  if (!claim || claim.id !== claimId) {
    return <InsuranceFrame crumbs={crumbs} title="Insurance claim"><LoadingState label="Loading the claim…" error={resource.error} onRetry={resource.reload} /></InsuranceFrame>
  }

  const status = CLAIM_STATUS[claim.status]
  const processes = can('insurance.process')
  const prepares = can('insurance.claims')
  const worksClaims = processes || prepares
  const kinds = Object.entries(CLAIM_DOCUMENTS).filter(([kind]) => worksClaims || (can('clinical.write') && TREATMENT_DOCUMENTS.includes(kind)))
  const open = claim.status === 'draft' || claim.status === 'query'
  const applied = (next, message) => {
    setChanged(next)
    setDialog(null)
    setNotice(message)
  }
  const move = async (body) => applied(await insuranceApi.moveClaim(claim.id, body), `${claim.reference} is now ${CLAIM_STATUS[body.to].label.toLowerCase()}.`)
  const updateReferences = async (body) => applied(await insuranceApi.updateReferences(claim.id, body), 'References and notes saved.')
  const invoicePath = pathFor(ROUTES.billingInvoice, { invoiceId: claim.invoice.reference })
  // While the insurer has the claim through NHCX it is not edited here; once pre-authorised it is not discarded.
  const withInsurer = (claim.nhcxClaim && claim.nhcxClaim !== 'failed') || ['sent', 'acknowledged', 'query'].includes(claim.nhcxPreauth)
  const keep = withInsurer || claim.nhcxPreauth === 'approved'
  const reloadClaim = () => {
    setChanged(null)
    resource.reload()
  }

  return (
    <InsuranceFrame
      crumbs={crumbs}
      title={<span className="flex flex-wrap items-center gap-3">{claim.reference}<StatusPill tone={status.tone}>{status.label}</StatusPill></span>}
      description={`${claim.patient.fullName} · ${claim.insurer.name} · ${METHODS[claim.method]}`}
      actions={
        <>
          {prepares && claim.status === 'draft' && !keep && <ActionButton variant="danger" onClick={() => setDialog({ type: 'discard' })}>Discard</ActionButton>}
          {prepares && claim.status === 'draft' && !withInsurer && <ActionButton to={pathFor(ROUTES.insuranceClaimEdit, { claimId })}>Edit draft</ActionButton>}
          {processes && claim.nextStatuses.map((to) => <ActionButton key={to} variant={VARIANTS[to]} onClick={() => setDialog({ type: 'status', to })}>{claim.status === 'query' && to === 'submitted' ? 'Submit again' : CLAIM_STATUS[to].action}</ActionButton>)}
        </>
      }
    >
      {notice && <Banner tone="brand" className="mb-5" action={<button type="button" onClick={() => setNotice('')} className="text-xs font-semibold text-brand hover:underline">Dismiss</button>}>{notice}</Banner>}
      {claim.status === 'draft' && !processes && <Banner className="mb-5" title="Ready for billing">Someone who can process claims submits this draft to the insurer and records the result here.</Banner>}
      {claim.status === 'query' && <Banner tone="warning" className="mb-5" title="The insurer asked a question">{claim.queryDetails}</Banner>}
      {claim.status === 'rejected' && <Banner tone="danger" className="mb-5" title={`Rejected on ${day(claim.decidedOn)}`}>{claim.rejectionReason}</Banner>}
      {claim.status === 'settled' && claim.method === 'cashless' && <Banner className="mb-5" title="Record the payment in Billing">A settlement here does not add a payment to the invoice. Record the amount received against {claim.invoice.reference} in Billing.</Banner>}

      <div className="grid gap-5 lg:grid-cols-[1.9fr_1fr]">
        <div className="flex min-w-0 flex-col gap-5">
          <Panel title="Claim">
            <DetailList
              items={[
                { label: 'Invoice', value: <>{canOpen(invoicePath, can) ? <LinkTo to={invoicePath}>{claim.invoice.reference}</LinkTo> : claim.invoice.reference} · {day(claim.invoice.date)}</> },
                { label: 'Branch', value: claim.branch.name },
                { label: 'Doctor / therapist', value: claim.practitioner?.displayName ?? 'Not recorded' },
                { label: 'Claim type', value: METHODS[claim.method] },
                { label: 'Insurer reference', value: claim.insurerReference ?? '—' },
                { label: 'TPA reference', value: claim.tpaReference ?? '—' },
                { label: 'Treatment', value: claim.treatment, full: true },
                { label: 'Staff notes', value: claim.staffNotes || '—', full: true },
              ]}
            />
            {processes && <div className="mt-4 border-t border-slate-100 pt-4"><ActionButton size="sm" onClick={() => setDialog({ type: 'references' })}>Edit references and notes</ActionButton></div>}
          </Panel>
          <Panel title="Patient and policy">
            <DetailList
              items={[
                { label: 'Patient', value: <><LinkTo to={pathFor(ROUTES.patientInsurance, { patientId: claim.patient.id })}>{claim.patient.fullName}</LinkTo> · {claim.patient.mrn}</> },
                { label: 'Mobile', value: claim.patient.mobile },
                { label: 'Insurer', value: claim.insurer.name },
                { label: 'TPA', value: claim.tpa?.name ?? 'Direct with insurer' },
                { label: 'Policy number', value: claim.policyNumber },
                { label: 'Policyholder', value: `${claim.policy.holderName} (${claim.policy.relationship})` },
                { label: 'Policy period', value: `${day(claim.policy.startDate)} – ${day(claim.policy.expiryDate)}` },
                { label: 'Sum insured', value: rupees(claim.policy.sumInsured) },
                { label: 'Agreement', value: <>{can('settings.organisation') ? <LinkTo to={pathFor(ROUTES.insuranceAgreementDetail, { agreementId: claim.agreement.id })}>{claim.agreement.code}</LinkTo> : claim.agreement.code} · {claim.agreement.reference}</> },
                { label: 'Agreement status', value: `${AGREEMENT_STATUS[claim.agreement.status].label} · term to ${day(claim.agreement.endDate)}` },
              ]}
            />
            {claim.policy.documents.length > 0 && <div className="mt-5"><p className="mb-2 text-[11px] text-outline">Policy documents</p><DocumentList documents={claim.policy.documents} labels={POLICY_DOCUMENTS} urlOf={insuranceApi.policyDocumentUrl} /></div>}
          </Panel>
          <Panel title="Claim documents">
            <DocumentList
              documents={claim.documents}
              labels={CLAIM_DOCUMENTS}
              kinds={kinds}
              urlOf={insuranceApi.claimDocumentUrl}
              onUpload={kinds.length ? async (kind, file) => setChanged(await insuranceApi.addClaimDocument(claim.id, kind, file)) : undefined}
              onRemove={worksClaims && open ? async (documentId) => setChanged(await insuranceApi.removeClaimDocument(claim.id, documentId)) : undefined}
            />
          </Panel>
          <NhcxClaimPanel claim={claim} processes={processes} onChanged={reloadClaim} />
        </div>

        <div className="flex flex-col gap-5 self-start">
          <Panel title="Amounts">
            <DetailList
              columns={1}
              items={[
                { label: 'Invoice total', value: rupees(claim.invoiceAmount) },
                { label: 'Requested', value: rupees(claim.requestedAmount) },
                { label: 'Approved', value: rupees(claim.approvedAmount) },
                { label: 'Patient responsibility', value: rupees(claim.patientResponsibility) },
                { label: 'Settled', value: rupees(claim.settledAmount) },
              ]}
            />
          </Panel>
          <Panel title="Dates">
            <DetailList
              columns={1}
              items={[
                { label: 'Created', value: `${stamp(claim.createdAt)} · ${claim.createdBy}` },
                { label: 'Submitted', value: day(claim.submittedOn) },
                { label: claim.status === 'rejected' ? 'Rejected' : 'Approved', value: day(claim.decidedOn) },
                { label: 'Settled', value: claim.settledOn ? `${day(claim.settledOn)} · ${claim.settlementReference}` : '—' },
              ]}
            />
          </Panel>
          <Panel title="Status history">
            <ol className="flex flex-col gap-4 text-xs">
              {claim.history.map((entry) => (
                <li key={entry.id} className="border-l-2 border-slate-200 pl-3">
                  <p className="font-semibold">{entry.fromStatus ? `${CLAIM_STATUS[entry.fromStatus].label} → ` : ''}{CLAIM_STATUS[entry.toStatus].label}</p>
                  <p className="text-outline">{stamp(entry.changedAt)} · {entry.changedBy}</p>
                  {entry.remarks && <p className="mt-1 text-on-surface-variant">{entry.remarks}</p>}
                </li>
              ))}
            </ol>
          </Panel>
        </div>
      </div>

      {dialog?.type === 'status' && <ClaimStatusDialog claim={claim} to={dialog.to} onClose={() => setDialog(null)} onSave={move} />}
      {dialog?.type === 'references' && <ClaimReferencesDialog claim={claim} onClose={() => setDialog(null)} onSave={updateReferences} />}
      {dialog?.type === 'discard' && <DiscardDialog claim={claim} onClose={() => setDialog(null)} onDiscarded={() => navigate(list, { replace: true })} />}
    </InsuranceFrame>
  )
}

function DiscardDialog({ claim, onClose, onDiscarded }) {
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const discard = async () => {
    setPending(true)
    setFailure('')
    try {
      await insuranceApi.discardClaim(claim.id)
      onDiscarded()
    } catch (failed) {
      setFailure(failed.message)
      setPending(false)
    }
  }
  return (
    <Modal
      open onClose={onClose} eyebrow={claim.reference} title="Discard this draft?"
      footer={<div className="flex justify-end gap-2"><ActionButton onClick={onClose}>Keep draft</ActionButton><ActionButton variant="danger" disabled={pending} onClick={discard}>{pending ? 'Discarding…' : 'Discard draft'}</ActionButton></div>}
    >
      <div className="flex flex-col gap-3 px-6 py-5 text-[13px]">
        <p>The draft and its uploaded documents are deleted. {claim.invoice.reference} stays as it is and can be claimed again.</p>
        {failure && <InfoNote tone="danger"><span role="alert">{failure}</span></InfoNote>}
      </div>
    </Modal>
  )
}
