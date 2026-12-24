import { Link } from 'react-router-dom'
import { Cell, Row, Table } from '../../../components/workspace/DataTable'
import StatusPill from '../../../components/workspace/StatusPill'
import { pathFor, ROUTES } from '../../../config/routes'
import { rupees, stamp } from '../../insurance/claimLogic'
import { methodLabel, PAYMENT_STATUS, refundStatus } from '../transactionView'

const HEADINGS = ['Transaction', 'Razorpay IDs', 'Patient', 'Booking', 'Branch / therapist', 'Amount', 'Method', 'Date and time', 'Payment / refund']
const small = 'text-xs text-outline'

// `can` hides links to pages the person may not open; `state` lets a transaction link back to the same filters.
export default function TransactionTable({ rows, can, state, empty }) {
  return (
    <Table headings={HEADINGS} minWidth={1080} empty={rows.length === 0 && empty}>
      {rows.map((row) => {
        const status = PAYMENT_STATUS[row.status]
        const refund = refundStatus(row)
        return (
          <Row key={row.id}>
            <Cell><Link to={pathFor(ROUTES.onlineTransaction, { transactionId: row.id })} state={state} className="font-semibold whitespace-nowrap text-brand hover:underline">{row.reference}</Link></Cell>
            <Cell className="font-mono text-[11px] whitespace-nowrap">{row.razorpayPaymentId ?? 'Not paid'}<br /><span className="text-outline">{row.razorpayOrderId ?? '—'}</span></Cell>
            <Cell>{can('patients.view') ? <Link to={pathFor(ROUTES.patientHub, { patientId: row.patient.id })} className="font-medium hover:underline">{row.patient.fullName}</Link> : <span className="font-medium">{row.patient.fullName}</span>}<br /><span className={`${small} whitespace-nowrap`}>{row.patient.mrn}</span></Cell>
            <Cell className="whitespace-nowrap">{can('bookings.view') ? <Link to={pathFor(ROUTES.appointment, { patientId: row.patient.id, appointmentId: row.booking.id })} className="hover:underline">{row.booking.reference}</Link> : row.booking.reference}</Cell>
            <Cell>{row.branch.name}<br /><span className={small}>{row.therapist.name}</span></Cell>
            <Cell className="font-semibold whitespace-nowrap">{rupees(row.amount)}</Cell>
            <Cell>{methodLabel(row.method)}{row.methodDetail && <><br /><span className={small}>{row.methodDetail}</span></>}</Cell>
            <Cell>{stamp(row.createdAt)}</Cell>
            <Cell>
              <span className="flex flex-col items-start gap-1">
                <StatusPill tone={status.tone}>{status.label}</StatusPill>
                {refund.label !== '—' && <StatusPill tone={refund.tone}>{refund.label}</StatusPill>}
                {row.refundedAmount > 0 && <span className={small}>{rupees(row.refundedAmount)} refunded</span>}
              </span>
            </Cell>
          </Row>
        )
      })}
    </Table>
  )
}
