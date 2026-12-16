import { useState } from 'react'
import { FilePlus2, Plus, Power } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import { Cell, Row, StatTiles, Table } from '../../../components/workspace/DataTable'
import Panel from '../../../components/workspace/Panel'
import { Banner, TextLink } from '../../../components/workspace/RecordKit'
import StatusPill from '../../../components/workspace/StatusPill'
import { pathFor, ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import { useAuth } from '../../auth/context/useAuth'
import { configApi } from '../../configuration/api'
import LoadingState from '../../patients/components/LoadingState'
import { formatDate } from '../../patients/format'
import { insuranceApi } from '../api'
import { AGREEMENT_STATUS } from '../claimLogic'
import ActivateAgreementDialog from '../components/ActivateAgreementDialog'
import AgreementDrawer from '../components/AgreementDrawer'
import ClaimTable from '../components/ClaimTable'
import ConfirmDialog from '../components/ConfirmDialog'
import EndAgreementDialog from '../components/EndAgreementDialog'
import InsuranceFrame from '../components/InsuranceFrame'
import PartnerDialog from '../components/PartnerDialog'
import PolicyRegister from '../components/PolicyRegister'
import ProviderTable from '../components/ProviderTable'
import { coverageRows, insuranceTiles, providerRows, tpaRows } from '../overviewView'
import { useInsuranceOverview } from '../useInsuranceOverview'

const CRUMBS = [{ label: 'Insurance Management' }]

function AgreementsPanel({ agreements, onOpen }) {
  return (
    <Panel title="Agreements" subtitle="Only an active agreement can be used for new claims" action={<ActionButton size="sm" icon={FilePlus2} onClick={() => onOpen('agreement')}>Add agreement</ActionButton>} bodyClassName="p-0!">
      <Table headings={['Reference', 'Insurance company', 'TPA', 'Validity', 'Status', 'Actions']} empty={agreements.length === 0 && 'No agreements yet.'}>
        {agreements.map((agreement) => {
          const status = AGREEMENT_STATUS[agreement.status]
          return (
            <Row key={agreement.id}>
              <Cell><TextLink to={pathFor(ROUTES.insuranceAgreementDetail, { agreementId: agreement.id })}>{agreement.reference}</TextLink><span className="block text-xs text-on-surface-variant">{agreement.code}</span></Cell>
              <Cell>{agreement.insurer.name}</Cell>
              <Cell>{agreement.tpa?.name ?? 'Direct'}</Cell>
              <Cell className="whitespace-nowrap">{formatDate(agreement.startDate)} – {formatDate(agreement.endDate)}</Cell>
              <Cell>
                <StatusPill tone={status.tone}>{status.label}</StatusPill>
                {agreement.endedOn && <span className="mt-1 block text-xs text-on-surface-variant">{formatDate(agreement.endedOn)}{agreement.endedBy && ` · ${agreement.endedBy}`}</span>}
              </Cell>
              <Cell>
                <div className="flex flex-wrap gap-2">
                  {agreement.status === 'draft' && <ActionButton size="sm" aria-label={`Edit ${agreement.reference}`} onClick={() => onOpen('agreement', agreement)}>Edit</ActionButton>}
                  {agreement.status === 'draft' && <ActionButton size="sm" variant="primary" aria-label={`Activate ${agreement.reference}`} onClick={() => onOpen('activate', agreement)}>Activate</ActionButton>}
                  {agreement.status === 'active' && <ActionButton size="sm" variant="danger" aria-label={`End ${agreement.reference}`} onClick={() => onOpen('end', agreement)}>End</ActionButton>}
                </div>
              </Cell>
            </Row>
          )
        })}
      </Table>
    </Panel>
  )
}

function CoveragePanel({ title, rows }) {
  return (
    <Panel title={title} bodyClassName="p-0!">
      <ul className="divide-y divide-slate-100">
        {rows.map((row) => (
          <li key={row.id} className="flex items-start justify-between gap-4 px-5 py-3 text-[13px]">
            <div className="min-w-0">
              <p className="font-semibold text-on-surface">{row.name}</p>
              <p className="text-xs text-on-surface-variant">{row.insurers.join(', ') || 'No active agreement covers this'}</p>
            </div>
            <StatusPill tone={row.insurers.length ? 'success' : 'neutral'}>{row.insurers.length ? 'Covered' : 'Not covered'}</StatusPill>
          </li>
        ))}
      </ul>
    </Panel>
  )
}

function RecentClaims() {
  const claims = useApiResource(() => insuranceApi.claims({ sort: 'createdAt', order: 'desc', page: 1, pageSize: 5 }), 'recent-claims')
  return (
    <Panel title="Latest claims" action={<ActionButton size="sm" to={ROUTES.insuranceClaims}>All claims</ActionButton>} bodyClassName="p-0!">
      {claims.data ? <ClaimTable claims={claims.data.data} empty="No claims yet." /> : <LoadingState label="Loading claims…" error={claims.loading ? null : claims.error} onRetry={claims.reload} />}
    </Panel>
  )
}

export default function InsuranceManagementPage() {
  const { can } = useAuth()
  const { data: overview, error, loading, reload } = useInsuranceOverview()
  // The open dialog and the record it is about.
  const [open, setOpen] = useState(null)
  const onOpen = (kind, item = null) => setOpen({ kind, item })
  const close = () => setOpen(null)
  const done = () => {
    close()
    reload()
  }

  if (!overview) {
    return (
      <InsuranceFrame crumbs={CRUMBS} title="Insurance Management">
        <LoadingState label="Loading insurance…" error={loading ? null : error} onRetry={reload} />
      </InsuranceFrame>
    )
  }

  const enabled = overview.acceptsInsurance === true
  const started = overview.partners.length > 0 || overview.agreements.length > 0
  const coverage = coverageRows(overview)
  const tpas = tpaRows(overview)
  const drafts = overview.totals.draftAgreements
  const partnerAction = (partner) => (
    <ActionButton size="sm" aria-label={`Turn ${partner.active ? 'off' : 'on'} ${partner.name}`} onClick={() => onOpen('partner', partner)}>{partner.active ? 'Turn off' : 'Turn on'}</ActionButton>
  )

  return (
    <InsuranceFrame
      crumbs={CRUMBS}
      title="Insurance Management"
      description="The insurers, TPAs and agreements of your clinic, and the patients they cover."
      actions={enabled && (
        <>
          <ActionButton icon={Power} onClick={() => onOpen('disable')}>Turn insurance off</ActionButton>
          <ActionButton icon={Plus} onClick={() => onOpen('tpa')}>Add TPA</ActionButton>
          <ActionButton variant="primary" icon={Plus} onClick={() => onOpen('insurer')}>Add insurance company</ActionButton>
        </>
      )}
    >
      {error && !loading && <Banner tone="danger" className="mb-5" title="These figures could not be refreshed" action={<ActionButton size="sm" onClick={reload}>Try again</ActionButton>}>{error.message}</Banner>}
      {!enabled && (
        <Banner className="mb-5" title="Insurance is disabled for this clinic" action={<ActionButton variant="primary" to={ROUTES.insuranceConfigure}>Configure Insurance</ActionButton>}>
          {overview.acceptsInsurance === null ? 'Add the insurers and TPAs you work with to start taking insured patients.' : 'Your clinic is set to not accept insurance. Configure it to start again.'}
        </Banner>
      )}
      {enabled && drafts > 0 && <Banner tone="warning" className="mb-5" title={`${drafts} draft agreement${drafts === 1 ? '' : 's'} to activate`}>Claims cannot use an agreement until you have checked its signed terms and activated it.</Banner>}

      <StatTiles className="mb-5" items={insuranceTiles(overview)} />

      {(enabled || started) && (
        <div className="grid grid-cols-1 gap-5">
          <Panel title="Insurance companies" bodyClassName="p-0!">
            <ProviderTable rows={providerRows(overview)} action={enabled ? partnerAction : undefined} />
          </Panel>
          <Panel title="TPAs" bodyClassName="p-0!">
            <Table headings={['TPA', 'Works with', 'Members', 'Status', 'Actions']} empty={tpas.length === 0 && 'No TPAs added. Agreements are direct with the insurer.'}>
              {tpas.map((tpa) => (
                <Row key={tpa.id} muted={!tpa.active}>
                  <Cell className="font-semibold">{tpa.name}</Cell>
                  <Cell>{tpa.insurers.join(', ') || '—'}</Cell>
                  <Cell>{tpa.members.registered}<span className="block text-xs text-on-surface-variant">{tpa.members.active} active</span></Cell>
                  <Cell><StatusPill tone={tpa.active ? 'success' : 'neutral'}>{tpa.active ? 'On' : 'Off'}</StatusPill></Cell>
                  <Cell>{enabled && partnerAction(tpa)}</Cell>
                </Row>
              ))}
            </Table>
          </Panel>
          <AgreementsPanel agreements={overview.agreements} onOpen={onOpen} />
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <CoveragePanel title="Covered branches" rows={coverage.branches} />
            <CoveragePanel title="Covered services" rows={coverage.services} />
          </div>
          {can('insurance.view') && <PolicyRegister insurers={overview.partners.filter((partner) => partner.type === 'insurer')} />}
          {can('insurance.view') && <RecentClaims />}
        </div>
      )}

      {(open?.kind === 'insurer' || open?.kind === 'tpa') && <PartnerDialog type={open.kind} partners={overview.partners} onClose={close} onDone={done} />}
      {open?.kind === 'agreement' && <AgreementDrawer agreement={open.item} partners={overview.partners} onClose={close} onSaved={done} />}
      {open?.kind === 'activate' && <ActivateAgreementDialog agreement={open.item} onClose={close} onDone={done} />}
      {open?.kind === 'end' && <EndAgreementDialog agreement={open.item} onClose={close} onDone={done} />}
      {open?.kind === 'partner' && (
        <ConfirmDialog
          title={`Turn ${open.item.active ? 'off' : 'on'} ${open.item.name}?`}
          confirmLabel={open.item.active ? 'Turn off' : 'Turn on'}
          pendingLabel="Saving…"
          onClose={close}
          onConfirm={async () => {
            await configApi.setPartnerActive(open.item.id, !open.item.active)
            done()
          }}
        >
          <p>{open.item.active ? 'It can no longer be chosen for new policies or agreements. Existing policies and claims are kept.' : 'It can be chosen again for new policies and agreements.'}</p>
        </ConfirmDialog>
      )}
      {open?.kind === 'disable' && (
        <ConfirmDialog
          title="Turn insurance off?"
          confirmLabel="Turn insurance off"
          pendingLabel="Saving…"
          variant="danger"
          onClose={close}
          onConfirm={async () => {
            await configApi.setAcceptance(false)
            done()
          }}
        >
          <p>Your clinic will show as not accepting insurance. Active agreements have to be ended first. Policies, claims and past agreements are kept.</p>
        </ConfirmDialog>
      )}
    </InsuranceFrame>
  )
}
