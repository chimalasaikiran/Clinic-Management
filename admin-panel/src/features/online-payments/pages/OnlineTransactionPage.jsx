import { useState } from 'react'
import { RefreshCw, Undo2 } from 'lucide-react'
import { useLocation, useParams } from 'react-router-dom'
import ActionButton from '../../../components/workspace/ActionButton'
import Breadcrumb from '../../../components/workspace/Breadcrumb'
import { Cell, Row, Table } from '../../../components/workspace/DataTable'
import DetailList from '../../../components/workspace/DetailList'
import PageIntro from '../../../components/workspace/PageIntro'
import Panel from '../../../components/workspace/Panel'
import { Banner, TextLink } from '../../../components/workspace/RecordKit'
import StatusPill from '../../../components/workspace/StatusPill'
import WorkspacePage from '../../../components/workspace/WorkspacePage'
import { pathFor, ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import { useAuth } from '../../auth/context/useAuth'
import { rupees, stamp } from '../../insurance/claimLogic'
import LoadingState from '../../patients/components/LoadingState'
import { STATUS_LABELS } from '../../patients/adapters'
import { useLiveRefresh } from '../../workspace/useLiveRefresh'
import { onlinePaymentsApi } from '../api'
import RefundDialog from '../components/RefundDialog'
import { eventLabel, methodLabel, PAYMENT_STATUS, REFUND_ENTRY, refundStatus, sourceLabel } from '../transactionView'

const Code = ({ children }) => <span className="font-mono text-xs break-all">{children ?? '—'}</span>

export default function OnlineTransactionPage() {
  const { transactionId } = useParams()
  const { can } = useAuth()
  const { state } = useLocation()
  const resource = useApiResource(() => onlinePaymentsApi.get(transactionId), transactionId)
  useLiveRefresh(['payments'], resource.reload)
  const [refunding, setRefunding] = useState(null)
  const [checking, setChecking] = useState(false)
  const [message, setMessage] = useState(null)
  const payment = resource.data?.id === transactionId ? resource.data : null
  const crumbs = <Breadcrumb items={[{ label: 'Online Transactions', to: `${ROUTES.onlineTransactions}${state?.search ?? ''}` }, { label: payment?.reference ?? 'Transaction' }]} />

  if (!payment) {
    return <WorkspacePage>{crumbs}<PageIntro title="Online transaction" /><LoadingState label="Loading the transaction…" error={resource.error} onRetry={resource.reload} /></WorkspacePage>
  }

  const status = PAYMENT_STATUS[payment.status]
  const refund = refundStatus(payment)
  const mayRefund = can('accounting.settlements') && payment.refundable > 0

  const check = async () => {
    setChecking(true)
    setMessage(null)
    try {
      await onlinePaymentsApi.sync(payment.id)
      setMessage({ tone: 'brand', text: 'Checked with Razorpay. This page shows the latest status.' })
      resource.reload()
    } catch (failed) {
      setMessage({ tone: 'danger', text: failed.message })
    } finally {
      setChecking(false)
    }
  }
  const sendRefund = async (body) => {
    try {
      await onlinePaymentsApi.refund(payment.id, body)
    } catch (failed) {
      if (failed.code !== 'REFUNDS_CHANGED') throw failed
      // Someone else refunded in the meantime: show what is left before anyone tries again.
      setRefunding(null)
      setMessage({ tone: 'danger', text: failed.message })
      resource.reload()
      return
    }
    setRefunding(null)
    setMessage({ tone: 'brand', text: `Refund of ${rupees(body.amount)} requested. Its progress is shown below.` })
    resource.reload()
  }

  return (
    <WorkspacePage>
      {crumbs}
      <PageIntro
        title={<span className="flex flex-wrap items-center gap-3">{payment.reference}<StatusPill tone={status.tone}>{status.label}</StatusPill>{!payment.live && <StatusPill tone="warning">Test mode</StatusPill>}</span>}
        description={`${rupees(payment.amount)} · ${payment.patient.fullName} · ${stamp(payment.createdAt)}`}
        actions={
          <>
            <ActionButton icon={RefreshCw} disabled={checking} onClick={check}>{checking ? 'Checking…' : 'Check with Razorpay'}</ActionButton>
            {mayRefund && <ActionButton variant="danger" icon={Undo2} onClick={() => setRefunding(payment)}>Refund</ActionButton>}
          </>
        }
      />
      {message && <Banner tone={message.tone} className="mb-5">{message.text}</Banner>}
      {payment.needsReview && <Banner tone="danger" className="mb-5" title="Paid, but the visit is cancelled">Nothing is refunded automatically. Refund this payment, or book a new visit for the patient.</Banner>}
      {payment.errorMessage && payment.status !== 'paid' && <Banner tone="warning" className="mb-5" title="Last attempt">{payment.errorMessage}</Banner>}

      <div className="grid gap-5 lg:grid-cols-[1.9fr_1fr]">
        <div className="flex min-w-0 flex-col gap-5">
          <Panel title="Payment">
            <DetailList
              items={[
                { label: 'Razorpay payment ID', value: <Code>{payment.razorpayPaymentId}</Code> },
                { label: 'Razorpay order ID', value: <Code>{payment.razorpayOrderId}</Code> },
                { label: 'Method', value: [methodLabel(payment.method), payment.methodDetail].filter(Boolean).join(' · ') },
                { label: 'Paid on', value: payment.paidAt ? stamp(payment.paidAt) : '—' },
                { label: 'Receipt', value: payment.ledger?.receiptNumber ? <TextLink to={pathFor(ROUTES.billingReceipt, { receiptId: payment.ledger.receiptNumber })}>{payment.ledger.receiptNumber}</TextLink> : '—' },
                { label: 'Billing payment', value: payment.ledger?.reference ?? '—' },
              ]}
            />
          </Panel>
          <Panel title="Patient and booking">
            <DetailList
              items={[
                { label: 'Patient', value: <>{can('patients.view') ? <TextLink to={pathFor(ROUTES.patientHub, { patientId: payment.patient.id })}>{payment.patient.fullName}</TextLink> : payment.patient.fullName} · {payment.patient.mrn}</> },
                { label: 'Paid by', value: [payment.payer.fullName, payment.payer.mobile].filter(Boolean).join(' · ') },
                { label: 'Booking', value: <>{can('bookings.view') ? <TextLink to={pathFor(ROUTES.appointment, { patientId: payment.patient.id, appointmentId: payment.booking.id })}>{payment.booking.reference}</TextLink> : payment.booking.reference} · {STATUS_LABELS[payment.booking.status]}</> },
                { label: 'Visit', value: stamp(payment.booking.startsAt) },
                { label: 'Service', value: payment.booking.serviceName ?? '—' },
                { label: 'Therapist', value: payment.therapist.name },
                { label: 'Branch', value: payment.branch.name },
              ]}
            />
          </Panel>
          <Panel title="Refunds" bodyClassName="p-0!">
            <Table headings={['Refund', 'Amount', 'Reason', 'Requested', 'Completed', 'Status']} minWidth={720} empty={payment.refunds.length === 0 && 'No refunds for this payment.'}>
              {payment.refunds.map((entry) => (
                <Row key={entry.id}>
                  <Cell><span className="font-semibold">{entry.reference}</span><br /><Code>{entry.razorpayRefundId}</Code></Cell>
                  <Cell className="whitespace-nowrap">{rupees(entry.amount)}</Cell>
                  <Cell>{entry.reason}{entry.notes && <><br /><span className="text-xs text-outline">{entry.notes}</span></>}</Cell>
                  <Cell>{stamp(entry.requestedAt)}<br /><span className="text-xs text-outline">{entry.requestedBy ?? 'Razorpay dashboard'}</span></Cell>
                  <Cell>{entry.completedAt ? stamp(entry.completedAt) : '—'}</Cell>
                  <Cell><StatusPill tone={REFUND_ENTRY[entry.status].tone}>{REFUND_ENTRY[entry.status].label}</StatusPill>{entry.error && <p className="mt-1 text-xs text-danger">{entry.error}</p>}</Cell>
                </Row>
              ))}
            </Table>
          </Panel>
        </div>

        <div className="flex flex-col gap-5 self-start">
          <Panel title="Amounts" action={<StatusPill tone={refund.tone}>{refund.label}</StatusPill>}>
            <DetailList
              columns={1}
              items={[
                { label: 'Amount', value: `${rupees(payment.amount)}${payment.tax > 0 ? ` (including ${rupees(payment.tax)} tax)` : ''}` },
                { label: 'Refunded', value: rupees(payment.refundedAmount) },
                { label: 'Refund in progress', value: rupees(payment.refundPending) },
                { label: 'Can still be refunded', value: rupees(payment.refundable) },
              ]}
            />
          </Panel>
          <Panel title="History">
            <ol className="flex flex-col gap-4 text-xs">
              {payment.events.map((event) => (
                <li key={event.id}>
                  <p className="text-[13px] font-semibold">{eventLabel(event.action)}</p>
                  {event.note && <p className="break-words text-on-surface-variant">{event.note}</p>}
                  <p className="text-outline">{stamp(event.at)} · {event.by ?? sourceLabel(event.source)}</p>
                </li>
              ))}
            </ol>
          </Panel>
        </div>
      </div>
      {refunding && <RefundDialog payment={refunding} onClose={() => setRefunding(null)} onSubmit={sendRefund} />}
    </WorkspacePage>
  )
}
