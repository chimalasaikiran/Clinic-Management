import { useState } from 'react'
import { Copy } from 'lucide-react'
import ActionButton from '../../../components/workspace/ActionButton'
import Breadcrumb from '../../../components/workspace/Breadcrumb'
import { InfoNote, Toggle } from '../../../components/workspace/controls'
import DetailList from '../../../components/workspace/DetailList'
import { TextInput } from '../../../components/workspace/FormControls'
import PageIntro from '../../../components/workspace/PageIntro'
import Panel from '../../../components/workspace/Panel'
import { Banner } from '../../../components/workspace/RecordKit'
import StatusPill from '../../../components/workspace/StatusPill'
import WorkspacePage from '../../../components/workspace/WorkspacePage'
import { ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import { stamp } from '../../insurance/claimLogic'
import ConfirmDialog from '../../insurance/components/ConfirmDialog'
import LoadingState from '../../patients/components/LoadingState'
import { onlinePaymentsApi } from '../api'

const STATUS = { connected: { label: 'Connected', tone: 'success' }, error: { label: 'Not working', tone: 'danger' }, not_connected: { label: 'Not connected', tone: 'neutral' } }
const EVENTS = ['payment.authorized', 'payment.captured', 'payment.failed', 'order.paid', 'refund.created', 'refund.processed', 'refund.failed']

export default function PaymentGatewayPage() {
  const resource = useApiResource(() => onlinePaymentsApi.gateway(), 'payment-gateway')
  const [saved, setSaved] = useState(null)
  const gateway = saved ?? resource.data
  const reload = () => {
    setSaved(null)
    resource.reload()
  }

  return (
    <WorkspacePage>
      <Breadcrumb items={[{ label: 'Online Transactions', to: ROUTES.onlineTransactions }, { label: 'Payment gateway' }]} />
      <PageIntro title="Payment gateway" description="The Razorpay account that receives payments patients make in the app." />
      {!gateway || resource.error ? <LoadingState label="Loading the gateway settings…" error={resource.error} onRetry={reload} /> : <Settings key={gateway.version} gateway={gateway} onSaved={setSaved} />}
    </WorkspacePage>
  )
}

function Settings({ gateway, onSaved }) {
  const [values, setValues] = useState({ keyId: gateway.keyId ?? '', keySecret: '', webhookSecret: '', enabled: gateway.enabled })
  const [errors, setErrors] = useState({})
  const [failure, setFailure] = useState('')
  const [pending, setPending] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const [copied, setCopied] = useState(false)
  const set = (key, value) => setValues((current) => ({ ...current, [key]: value }))
  const field = (key) => ({ value: values[key], error: errors[key], onChange: (event) => set(key, event.target.value) })
  const secretHint = (kept) => (kept ? 'Saved. Leave empty to keep it.' : 'Stored encrypted and never shown again.')
  const status = STATUS[gateway.status]

  const save = async (event) => {
    event.preventDefault()
    setPending(true)
    setErrors({})
    setFailure('')
    try {
      onSaved(await onlinePaymentsApi.saveGateway({ ...values, keyId: values.keyId.trim(), version: gateway.version }))
    } catch (failed) {
      setErrors(failed.fieldErrors?.() ?? {})
      setFailure(failed.message)
      setPending(false)
    }
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(gateway.webhookUrl)
      setCopied(true)
    } catch {
      setFailure('The address could not be copied. Select it and copy it by hand.')
    }
  }

  return (
    <>
      {!gateway.encryptionReady && <Banner tone="danger" className="mb-5" title="The server cannot store payment keys yet">Set MESSAGING_SECRET_KEY on the server first. Keys are only ever stored encrypted.</Banner>}
      {gateway.status === 'error' && <Banner tone="danger" className="mb-5" title="Razorpay refused these keys">{gateway.lastError} Online payment stays off until the keys work.</Banner>}
      {gateway.live === false && <Banner tone="warning" className="mb-5" title="Test mode">Patients can only make test payments. They are written to Billing marked TEST MODE, so test with a separate organisation.</Banner>}

      <div className="grid gap-5 lg:grid-cols-[1.6fr_1fr]">
        <form onSubmit={save} noValidate>
          <Panel title="Razorpay account" action={<StatusPill tone={status.tone}>{status.label}</StatusPill>}>
            <div className="grid gap-4">
              <TextInput label="Key ID" required autoComplete="off" spellCheck={false} placeholder="rzp_test_…" hint={gateway.liveAllowed ? undefined : 'Live keys are switched off on this server.'} {...field('keyId')} />
              <TextInput label="Key secret" type="password" autoComplete="new-password" required={!gateway.saved.keySecret} hint={secretHint(gateway.saved.keySecret)} {...field('keySecret')} />
              <TextInput label="Webhook secret" type="password" autoComplete="new-password" hint={gateway.saved.webhookSecret ? secretHint(true) : 'At least 16 characters. Use the same one in the Razorpay dashboard.'} {...field('webhookSecret')} />
              <div className="flex items-start justify-between gap-4 rounded-md border border-slate-200 p-4">
                <div><p className="text-[13px] font-semibold">Offer online payment in the app</p><p className="text-xs text-on-surface-variant">Paying at the clinic stays available either way.</p></div>
                <Toggle label="Offer online payment in the app" checked={values.enabled} onChange={(value) => set('enabled', value)} />
              </div>
              {failure && <InfoNote tone="danger"><span role="alert">{failure}</span></InfoNote>}
            </div>
            <div className="mt-5 flex flex-wrap justify-between gap-2 border-t border-slate-100 pt-4">
              {gateway.keyId ? <ActionButton variant="danger" onClick={() => setDisconnecting(true)}>Disconnect</ActionButton> : <span />}
              <ActionButton type="submit" variant="primary" disabled={pending || !gateway.encryptionReady}>{pending ? 'Checking with Razorpay…' : 'Save and check'}</ActionButton>
            </div>
          </Panel>
        </form>

        <Panel title="Webhook" subtitle="Lets Razorpay report payments and refunds even when the patient’s app is closed." className="self-start">
          <DetailList
            columns={1}
            items={[
              { label: 'Address', value: gateway.webhookUrl ? <span className="flex items-start gap-2"><code className="min-w-0 flex-1 text-xs break-all">{gateway.webhookUrl}</code><ActionButton size="sm" icon={Copy} onClick={copy}>{copied ? 'Copied' : 'Copy'}</ActionButton></span> : gateway.keyId ? 'Set PUBLIC_API_URL on the server to see the address.' : 'Shown once the keys are saved.' },
              { label: 'Last received', value: gateway.webhookSeenAt ? stamp(gateway.webhookSeenAt) : 'Nothing received yet' },
              { label: 'Keys last checked', value: gateway.verifiedAt ? stamp(gateway.verifiedAt) : '—' },
              { label: 'Events to select in Razorpay', value: <span className="font-mono text-xs leading-5">{EVENTS.map((event) => <span key={event} className="block">{event}</span>)}</span> },
            ]}
          />
        </Panel>
      </div>
      {disconnecting && (
        <ConfirmDialog
          title="Disconnect Razorpay?"
          confirmLabel="Disconnect"
          pendingLabel="Disconnecting…"
          variant="danger"
          onClose={() => setDisconnecting(false)}
          onConfirm={async () => onSaved(await onlinePaymentsApi.disconnectGateway(gateway.version))}
        >
          Patients can no longer pay online, and past payments cannot be refunded from here until the same account is connected again. The transaction history stays.
        </ConfirmDialog>
      )}
    </>
  )
}
