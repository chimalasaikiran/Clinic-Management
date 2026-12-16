import { Cell, Row, Table } from '../../../components/workspace/DataTable'
import { TextLink } from '../../../components/workspace/RecordKit'
import StatusPill from '../../../components/workspace/StatusPill'
import { pathFor, ROUTES } from '../../../config/routes'
import { initialsOf } from '../../configuration/configView'
import { formatDate } from '../../patients/format'
import { AGREEMENT_STATUS } from '../claimLogic'
import { methodNames, serviceNames } from '../overviewView'

const HEADINGS = ['Insurance company', 'TPA', 'Agreement', 'Validity', 'Payment methods', 'Branches', 'Services', 'Members']

// The clinic's insurers with the terms of their current agreement. `action` adds a last column.
export default function ProviderTable({ rows, action }) {
  return (
    <Table headings={action ? [...HEADINGS, 'Actions'] : HEADINGS} minWidth={1080} empty={rows.length === 0 && 'No insurance companies added yet.'}>
      {rows.map((row) => {
        const { agreement, members } = row
        const status = agreement && AGREEMENT_STATUS[agreement.status]
        return (
          <Row key={row.id} muted={!row.active}>
            <Cell>
              <span className="flex items-center gap-2.5">
                <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-surface-low text-[11px] font-bold text-on-surface-variant">{initialsOf(row.name)}</span>
                <span className="font-semibold">{row.name}{!row.active && <span className="block text-xs font-normal text-on-surface-variant">Turned off</span>}</span>
              </span>
            </Cell>
            <Cell>{agreement ? (agreement.tpa?.name ?? 'Direct') : '—'}</Cell>
            <Cell>
              {agreement ? (
                <>
                  <TextLink to={pathFor(ROUTES.insuranceAgreementDetail, { agreementId: agreement.id })}>{agreement.reference}</TextLink>
                  <span className="mt-1 block"><StatusPill tone={status.tone}>{status.label}</StatusPill></span>
                  {row.others > 0 && <span className="mt-1 block text-xs text-on-surface-variant">+{row.others} more</span>}
                </>
              ) : 'No agreement'}
            </Cell>
            <Cell className="whitespace-nowrap">{agreement ? <>{formatDate(agreement.startDate)}<br />to {formatDate(agreement.endDate)}</> : '—'}</Cell>
            <Cell>{agreement ? methodNames(agreement.methods) : '—'}</Cell>
            <Cell>{agreement?.branches.map((branch) => branch.name).join(', ') || '—'}</Cell>
            <Cell>{agreement ? serviceNames(agreement.coverage) : '—'}</Cell>
            <Cell className="whitespace-nowrap"><span className="font-semibold">{members.registered}</span><span className="block text-xs text-on-surface-variant">{members.active} active</span></Cell>
            {action && <Cell>{action(row)}</Cell>}
          </Row>
        )
      })}
    </Table>
  )
}
