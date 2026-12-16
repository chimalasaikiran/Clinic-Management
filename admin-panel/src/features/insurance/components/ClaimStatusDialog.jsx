import { useState } from 'react'
import ActionButton from '../../../components/workspace/ActionButton'
import { InfoNote } from '../../../components/workspace/controls'
import { TextInput } from '../../../components/workspace/FormControls'
import Modal from '../../../components/workspace/Modal'
import { localToday } from '../../patients/format'
import { CLAIM_STATUS, rupees, statusRequest, statusValues, validateStatus } from '../claimLogic'
import TextArea from './TextArea'

const TEXT = {
  submitted: 'Submit the claim on the insurer’s or TPA’s own portal first, then record the reference they gave you.',
  query: 'Record what the insurer or TPA asked for. The claim can be submitted again once it is answered.',
  approved: 'Record the decision as written in the insurer’s approval.',
  rejected: 'A rejected claim is closed. The invoice can then be claimed again with a new claim.',
  settled: 'Record the payment made for this claim. This does not add a payment to the invoice; record that separately in Billing.',
}

// Records one step of the claim: each status asks for its own details, and the change is final once saved.
export default function ClaimStatusDialog({ claim, to, onClose, onSave }) {
  const today = localToday()
  const [values, setValues] = useState(() => statusValues(claim, today))
  const [errors, setErrors] = useState({})
  const [failure, setFailure] = useState('')
  const [pending, setPending] = useState(false)
  const field = (key) => ({ value: values[key], error: errors[key], onChange: (event) => setValues((current) => ({ ...current, [key]: event.target.value })) })
  const { action } = CLAIM_STATUS[to]

  const save = async (event) => {
    event.preventDefault()
    const found = validateStatus(to, values, claim, today)
    setErrors(found)
    setFailure('')
    if (Object.keys(found).length) return
    setPending(true)
    try {
      await onSave(statusRequest(to, values, claim))
    } catch (failed) {
      setErrors(failed.fieldErrors?.() ?? {})
      setFailure(failed.message)
      setPending(false)
    }
  }

  return (
    <Modal open onClose={onClose} eyebrow={claim.reference} title={action} description={TEXT[to]}>
      <form onSubmit={save} noValidate>
        <div className="grid gap-4 px-6 py-5 sm:grid-cols-2">
          {to === 'submitted' && (
            <>
              <TextInput label="Insurer claim reference" maxLength={80} {...field('insurerReference')} />
              <TextInput label="TPA claim reference" maxLength={80} {...field('tpaReference')} />
              {!claim.submittedOn && <TextInput label="Submitted on" type="date" required max={today} {...field('submittedOn')} />}
            </>
          )}
          {to === 'query' && <div className="sm:col-span-2"><TextArea label="What was asked" required maxLength={1000} {...field('queryDetails')} /></div>}
          {to === 'approved' && (
            <>
              <TextInput label="Approved amount (₹)" required inputMode="decimal" hint={`Requested ${rupees(claim.requestedAmount)}`} {...field('approvedAmount')} />
              <TextInput label="Patient responsibility (₹)" inputMode="decimal" hint="Optional" {...field('patientResponsibility')} />
              <TextInput label="Approval date" type="date" required max={today} {...field('decidedOn')} />
            </>
          )}
          {to === 'rejected' && (
            <>
              <div className="sm:col-span-2"><TextArea label="Rejection reason" required maxLength={1000} {...field('rejectionReason')} /></div>
              <TextInput label="Rejection date" type="date" required max={today} {...field('decidedOn')} />
            </>
          )}
          {to === 'settled' && (
            <>
              <TextInput label="Settled amount (₹)" required inputMode="decimal" hint={`Approved ${rupees(claim.approvedAmount)}`} {...field('settledAmount')} />
              <TextInput label="Settlement date" type="date" required max={today} {...field('settledOn')} />
              <TextInput label="Payment reference (UTR)" required maxLength={80} {...field('settlementReference')} />
            </>
          )}
          <div className="sm:col-span-2"><TextArea label="Remarks" rows={2} maxLength={1000} {...field('remarks')} /></div>
          {failure && <InfoNote tone="danger" className="sm:col-span-2"><span role="alert">{failure}</span></InfoNote>}
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-200 px-6 py-4">
          <ActionButton onClick={onClose}>Cancel</ActionButton>
          <ActionButton type="submit" variant="primary" disabled={pending}>{pending ? 'Saving…' : 'Save status'}</ActionButton>
        </div>
      </form>
    </Modal>
  )
}
