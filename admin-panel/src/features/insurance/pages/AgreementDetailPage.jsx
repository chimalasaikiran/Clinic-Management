import { useState } from 'react'
import { useParams } from 'react-router-dom'
import ActionButton from '../../../components/workspace/ActionButton'
import DetailList from '../../../components/workspace/DetailList'
import Panel from '../../../components/workspace/Panel'
import { Banner } from '../../../components/workspace/RecordKit'
import StatusPill from '../../../components/workspace/StatusPill'
import { ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import { configApi } from '../../configuration/api'
import LoadingState from '../../patients/components/LoadingState'
import { formatDate } from '../../patients/format'
import { AGREEMENT_STATUS, stamp } from '../claimLogic'
import ActivateAgreementDialog from '../components/ActivateAgreementDialog'
import AgreementDrawer from '../components/AgreementDrawer'
import EndAgreementDialog from '../components/EndAgreementDialog'
import InsuranceFrame from '../components/InsuranceFrame'
import { BILLING_METHODS, COVERAGE_SERVICES } from '../data/options'

const names = (list, ids) => list.filter((entry) => ids.includes(entry.id)).map((entry) => entry.label).join(', ') || '—'

export default function AgreementDetailPage() {
  const { agreementId } = useParams()
  const overview = useApiResource(() => configApi.insurance(), 'agreement-detail')
  const [open, setOpen] = useState(null)
  const agreement = overview.data?.agreements.find((entry) => entry.id === agreementId)
  const crumbs = [{ label: 'Insurance Management', to: ROUTES.insurance }, { label: agreement?.code ?? 'Agreement' }]

  if (!agreement) {
    const missing = overview.data && !overview.loading
    return (
      <InsuranceFrame crumbs={crumbs} title="Insurance agreement">
        {missing ? <Banner tone="warning" title="Agreement not found">It may belong to another organisation. Open it from Insurance Management.</Banner> : <LoadingState label="Loading the agreement…" error={overview.error} onRetry={overview.reload} />}
      </InsuranceFrame>
    )
  }

  const status = AGREEMENT_STATUS[agreement.status]
  const done = () => {
    setOpen(null)
    overview.reload()
  }
  const close = () => setOpen(null)

  return (
    <InsuranceFrame
      crumbs={crumbs}
      title={<span className="flex flex-wrap items-center gap-3">{agreement.insurer.name}<StatusPill tone={status.tone}>{status.label}</StatusPill></span>}
      description={`${agreement.code} · ${agreement.reference}`}
      actions={
        <>
          {agreement.status === 'draft' && <ActionButton onClick={() => setOpen('edit')}>Edit agreement</ActionButton>}
          {agreement.status === 'draft' && <ActionButton variant="primary" onClick={() => setOpen('activate')}>Activate agreement</ActionButton>}
          {agreement.status === 'active' && <ActionButton variant="danger" onClick={() => setOpen('end')}>End Agreement</ActionButton>}
        </>
      }
    >
      {agreement.status === 'draft' && <Banner className="mb-5" title="Draft">Claims cannot use it until it is activated. Check the signed terms with the insurer first.</Banner>}
      {agreement.status === 'ended' && <Banner className="mb-5" title={`Ended on ${formatDate(agreement.endedOn ?? agreement.endDate)}`}>It cannot be used for new claims. Claims made under it are kept and can still be followed to settlement.</Banner>}
      {agreement.status === 'expired' && <Banner tone="warning" className="mb-5" title={`Expired on ${formatDate(agreement.endDate)}`}>It cannot be used for new claims. Draft a new agreement to continue with this insurer.</Banner>}

      <div className="grid gap-5 lg:grid-cols-2">
        <Panel title="Agreement">
          <DetailList
            items={[
              { label: 'Insurer', value: agreement.insurer.name },
              { label: 'Servicing TPA', value: agreement.tpa?.name ?? 'Direct with insurer' },
              { label: 'Start date', value: formatDate(agreement.startDate) },
              { label: 'End date', value: formatDate(agreement.endDate) },
              { label: 'Billing methods', value: names(BILLING_METHODS, agreement.methods) },
              { label: 'Agreement document', value: agreement.document ? <a href={configApi.documentUrl(agreement.document.id)} target="_blank" rel="noreferrer" className="font-semibold text-brand hover:underline">{agreement.document.fileName}</a> : 'Not attached' },
            ]}
          />
        </Panel>
        <Panel title="Coverage">
          <DetailList
            columns={1}
            items={[
              { label: 'Branches', value: agreement.branches.map((branch) => branch.name).join(', ') },
              { label: 'Services', value: names(COVERAGE_SERVICES, agreement.coverage) },
            ]}
          />
        </Panel>
        <Panel title="Record" className="lg:col-span-2">
          <DetailList
            items={[
              { label: 'Drafted', value: `${stamp(agreement.createdAt)} · ${agreement.createdBy}` },
              { label: 'Activated', value: agreement.activatedAt ? `${stamp(agreement.activatedAt)} · ${agreement.activatedBy}` : 'Not activated' },
              ...(agreement.endedAt ? [{ label: 'Ended', value: `${stamp(agreement.endedAt)}${agreement.endedBy ? ` · ${agreement.endedBy}` : ''}` }] : []),
            ]}
          />
        </Panel>
      </div>
      {open === 'edit' && <AgreementDrawer agreement={agreement} partners={overview.data.partners} onClose={close} onSaved={done} />}
      {open === 'activate' && <ActivateAgreementDialog agreement={agreement} onClose={close} onDone={done} />}
      {open === 'end' && <EndAgreementDialog agreement={agreement} onClose={close} onDone={done} />}
    </InsuranceFrame>
  )
}
