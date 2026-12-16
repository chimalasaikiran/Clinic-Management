import { InfoNote } from '../../../components/workspace/controls'
import { configApi } from '../../configuration/api'
import ConfirmDialog from './ConfirmDialog'

export default function EndAgreementDialog({ agreement, onClose, onDone }) {
  return (
    <ConfirmDialog
      eyebrow={agreement.code}
      title="End this agreement?"
      description={`${agreement.insurer.name} · ${agreement.reference}`}
      confirmLabel="End agreement"
      pendingLabel="Ending…"
      cancelLabel="Keep agreement"
      variant="danger"
      onClose={onClose}
      onConfirm={async () => {
        await configApi.endAgreement(agreement.id, agreement.version)
        onDone()
      }}
    >
      <p>It ends today and cannot be used for new claims. An ended agreement cannot be turned on again; add a new one to continue with this insurer.</p>
      <InfoNote>Claims already submitted under it, and all past claims and invoices, stay as they are. Your name and the time are recorded.</InfoNote>
    </ConfirmDialog>
  )
}
