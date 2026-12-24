import { useState } from 'react'
import ActionButton from '../../../components/workspace/ActionButton'
import { InfoNote } from '../../../components/workspace/controls'
import { SelectInput, TextInput } from '../../../components/workspace/FormControls'
import Modal from '../../../components/workspace/Modal'
import { rupees } from '../../insurance/claimLogic'
import TextArea from '../../insurance/components/TextArea'
import { REFUND_REASONS, refundRequest } from '../transactionView'

// Sends money back through Razorpay. Asks once more with the final amount, as a refund cannot be undone.
export default function RefundDialog({ payment, onClose, onSubmit }) {
  const [values, setValues] = useState({ amount: String(payment.refundable), reason: '', notes: '' })
  const [errors, setErrors] = useState({})
  const [failure, setFailure] = useState('')
  const [step, setStep] = useState('edit')
  const [pending, setPending] = useState(false)
  const field = (key) => ({ value: values[key], error: errors[key], onChange: (event) => setValues((current) => ({ ...current, [key]: event.target.value })) })

  const submit = async (event) => {
    event.preventDefault()
    const { errors: found, body } = refundRequest(values, payment)
    setErrors(found)
    setFailure('')
    if (Object.keys(found).length) return
    if (step === 'edit') {
      setStep('confirm')
      return
    }
    setPending(true)
    try {
      await onSubmit(body)
    } catch (failed) {
      setErrors(failed.fieldErrors?.() ?? {})
      setFailure(failed.message)
      setStep('edit')
      setPending(false)
    }
  }

  const amount = Number(values.amount)
  return (
    <Modal open onClose={pending ? () => {} : onClose} eyebrow={payment.reference} title="Refund through Razorpay" description={`Paid ${rupees(payment.amount)} · ${rupees(payment.refundable)} can still be refunded`}>
      <form onSubmit={submit} noValidate>
        {step === 'edit' ? (
          <div className="grid gap-4 px-6 py-5 sm:grid-cols-2">
            <TextInput label="Refund amount (₹)" required inputMode="decimal" {...field('amount')} />
            <SelectInput label="Reason" required placeholder="Choose a reason" options={REFUND_REASONS} {...field('reason')} />
            <div className="sm:col-span-2"><TextArea label="Notes" rows={2} maxLength={500} {...field('notes')} /></div>
          </div>
        ) : (
          <p className="px-6 py-5 text-sm text-on-surface-variant">
            <strong className="text-on-surface">{rupees(amount)}</strong> goes back to the method {payment.patient.fullName} paid with. {amount === payment.refundable ? 'Nothing more can be refunded after this.' : `${rupees(payment.refundable - amount)} stays refundable.`} A refund cannot be undone.
          </p>
        )}
        {failure && <InfoNote tone="danger" className="mx-6 mb-5"><span role="alert">{failure}</span></InfoNote>}
        <div className="flex justify-end gap-2 border-t border-slate-200 px-6 py-4">
          <ActionButton disabled={pending} onClick={step === 'edit' ? onClose : () => setStep('edit')}>{step === 'edit' ? 'Cancel' : 'Back'}</ActionButton>
          <ActionButton type="submit" variant="primary" disabled={pending}>{pending ? 'Sending…' : step === 'edit' ? 'Continue' : `Refund ${rupees(amount)}`}</ActionButton>
        </div>
      </form>
    </Modal>
  )
}
