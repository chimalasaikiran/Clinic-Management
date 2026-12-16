import { Link } from 'react-router-dom'
import { Cell, Row, Table } from '../../../components/workspace/DataTable'
import StatusPill from '../../../components/workspace/StatusPill'
import { pathFor, ROUTES } from '../../../config/routes'
import { formatDate } from '../../patients/format'
import { CLAIM_STATUS, rupees } from '../claimLogic'

const HEADINGS = ['Claim', 'Patient', 'Insurer / TPA', 'Invoice', 'Requested', 'Approved', 'Status', 'Submitted', 'Branch', 'Actions']

// `state` is carried to the claim so its back link can restore the list's filters.
export default function ClaimTable({ claims, canEdit, state, empty }) {
  return (
    <Table headings={HEADINGS} minWidth={1080} empty={claims.length === 0 && empty}>
      {claims.map((claim) => {
        const to = pathFor(ROUTES.insuranceClaim, { claimId: claim.id })
        const status = CLAIM_STATUS[claim.status]
        return (
          <Row key={claim.id}>
            <Cell><Link to={to} state={state} className="font-semibold whitespace-nowrap text-brand hover:underline">{claim.reference}</Link></Cell>
            <Cell><span className="font-medium">{claim.patient.fullName}</span><br /><span className="text-xs text-outline">{claim.patient.mrn}</span></Cell>
            <Cell>{claim.insurer.name}<br /><span className="text-xs text-outline">{claim.tpa?.name ?? 'No TPA'}</span></Cell>
            <Cell className="whitespace-nowrap">{claim.invoice.reference}</Cell>
            <Cell className="whitespace-nowrap">{rupees(claim.requestedAmount)}</Cell>
            <Cell className="whitespace-nowrap">{rupees(claim.approvedAmount)}</Cell>
            <Cell><StatusPill tone={status.tone}>{status.label}</StatusPill></Cell>
            <Cell className="whitespace-nowrap">{claim.submittedOn ? formatDate(claim.submittedOn) : '—'}</Cell>
            <Cell>{claim.branch.name}</Cell>
            <Cell className="whitespace-nowrap">
              <span className="flex gap-3 text-xs font-semibold text-brand">
                <Link to={to} state={state} aria-label={`View ${claim.reference}`} className="hover:underline">View</Link>
                {canEdit && claim.status === 'draft' && <Link to={pathFor(ROUTES.insuranceClaimEdit, { claimId: claim.id })} aria-label={`Edit ${claim.reference}`} className="hover:underline">Edit</Link>}
              </span>
            </Cell>
          </Row>
        )
      })}
    </Table>
  )
}
