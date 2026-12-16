import { useState } from 'react'
import ActionButton from '../../../components/workspace/ActionButton'
import { InfoNote } from '../../../components/workspace/controls'
import { TextInput } from '../../../components/workspace/FormControls'
import Modal from '../../../components/workspace/Modal'
import TextArea from './TextArea'

export default function ClaimReferencesDialog({ claim, onClose, onSave }) {
  const [values, setValues] = useState({ insurerReference: claim.insurerReference ?? '', tpaReference: claim.tpaReference ?? '', staffNotes: claim.staffNotes })
  const [failure, setFailure] = useState('')
  const [pending, setPending] = useState(false)
  const field = (key) => ({ value: values[key], onChange: (event) => setValues((current) => ({ ...current, [key]: event.target.value })) })

  const save = async (event) => {
    event.preventDefault()
    setPending(true)
    setFailure('')
    try {
      await onSave({ ...values, version: claim.version })
    } catch (failed) {
      setFailure(failed.message)
      setPending(false)
    }
  }

  return (
    <Modal open onClose={onClose} eyebrow={claim.reference} title="References and notes" description="The references the insurer and TPA use for this claim, and notes for your own team.">
      <form onSubmit={save} noValidate>
        <div className="grid gap-4 px-6 py-5 sm:grid-cols-2">
          <TextInput label="Insurer claim reference" maxLength={80} {...field('insurerReference')} />
          <TextInput label="TPA claim reference" maxLength={80} {...field('tpaReference')} />
          <div className="sm:col-span-2"><TextArea label="Staff notes" maxLength={2000} {...field('staffNotes')} /></div>
          {failure && <InfoNote tone="danger" className="sm:col-span-2"><span role="alert">{failure}</span></InfoNote>}
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-200 px-6 py-4">
          <ActionButton onClick={onClose}>Cancel</ActionButton>
          <ActionButton type="submit" variant="primary" disabled={pending}>{pending ? 'Saving…' : 'Save changes'}</ActionButton>
        </div>
      </form>
    </Modal>
  )
}
