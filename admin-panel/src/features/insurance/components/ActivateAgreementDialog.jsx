import { useState } from 'react'
import { CheckRow } from '../../../components/workspace/controls'
import { configApi } from '../../configuration/api'
import { formatDate } from '../../patients/format'
import ConfirmDialog from './ConfirmDialog'

const CONFIRMATION = 'I have checked the signed agreement, its dates and the branches it covers.'

export default function ActivateAgreementDialog({ agreement, onClose, onDone }) {
  const [checked, setChecked] = useState(false)
  return (
    <ConfirmDialog
      eyebrow={agreement.code}
      title="Activate this agreement?"
      description={`${agreement.insurer.name} · ${agreement.reference}`}
      confirmLabel="Activate agreement"
      pendingLabel="Activating…"
      blocked={!checked}
      onClose={onClose}
      onConfirm={async () => {
        await configApi.activateAgreement(agreement.id, agreement.version)
        onDone()
      }}
    >
      <p>Claims can then be made under it from {formatDate(agreement.startDate)} to {formatDate(agreement.endDate)}. Its terms cannot be edited once it is active.</p>
      <CheckRow checked={checked} label={CONFIRMATION} onChange={() => setChecked(!checked)}>{CONFIRMATION}</CheckRow>
    </ConfirmDialog>
  )
}
