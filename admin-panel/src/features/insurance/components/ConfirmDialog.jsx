import { useState } from 'react'
import ActionButton from '../../../components/workspace/ActionButton'
import { InfoNote } from '../../../components/workspace/controls'
import Modal from '../../../components/workspace/Modal'

// Asks before an insurance change. `onConfirm` does it; the dialog stays open with the reason if that fails.
export default function ConfirmDialog({ eyebrow, title, description, confirmLabel, pendingLabel, cancelLabel = 'Cancel', variant = 'primary', blocked = false, onConfirm, onClose, children }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  const confirm = async () => {
    setPending(true)
    setError('')
    try {
      await onConfirm()
    } catch (failed) {
      setError(failed.message)
      setPending(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow={eyebrow}
      title={title}
      description={description}
      footer={
        <div className="flex justify-end gap-2">
          <ActionButton onClick={onClose}>{cancelLabel}</ActionButton>
          <ActionButton variant={variant} disabled={pending || blocked} onClick={confirm}>{pending ? pendingLabel : confirmLabel}</ActionButton>
        </div>
      }
    >
      <div className="flex flex-col gap-3 px-6 py-5 text-[13px] leading-5">
        {children}
        {error && <InfoNote tone="danger"><span role="alert">{error}</span></InfoNote>}
      </div>
    </Modal>
  )
}
