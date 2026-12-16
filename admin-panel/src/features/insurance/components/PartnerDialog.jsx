import { useState } from 'react'
import { SelectInput, TextInput } from '../../../components/workspace/FormControls'
import { configApi } from '../../configuration/api'
import { PARTNERS } from '../data/options'
import { keyOf } from '../setupDraft'
import { validateUnlistedPartner } from '../validation'
import ConfirmDialog from './ConfirmDialog'

const OTHER = 'other'

// Adds an insurance company or a TPA, from the built-in list or by name.
export default function PartnerDialog({ type, partners, onClose, onDone }) {
  const [choice, setChoice] = useState('')
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const noun = type === 'tpa' ? 'TPA' : 'insurance company'
  const active = partners.filter((partner) => partner.active && partner.type === type)
  const taken = new Set(active.map((partner) => keyOf(type, partner.name)))
  const listed = PARTNERS.filter((partner) => (partner.type === 'TPA') === (type === 'tpa') && !taken.has(keyOf(type, partner.name)))

  const add = async () => {
    const found = choice === OTHER ? validateUnlistedPartner(name, active.map((partner) => partner.name)) : ''
    setError(found)
    if (found) throw new Error('Check the name above.')
    await configApi.addPartner(choice === OTHER ? { name: name.trim(), type, listed: false } : { name: choice, type, listed: true })
    onDone()
  }

  return (
    <ConfirmDialog title={`Add ${type === 'tpa' ? 'a TPA' : 'an insurance company'}`} description="Adding one records that you work with it. Claims also need an active agreement." confirmLabel={`Add ${noun}`} pendingLabel="Adding…" blocked={!choice} onClose={onClose} onConfirm={add}>
      <SelectInput label={type === 'tpa' ? 'TPA' : 'Insurance company'} required placeholder="Choose one" options={[...listed.map((partner) => partner.name), { value: OTHER, label: 'Not in this list' }]} value={choice} onChange={(event) => setChoice(event.target.value)} />
      {choice === OTHER && <TextInput label="Name" required maxLength={160} value={name} error={error} onChange={(event) => setName(event.target.value)} />}
    </ConfirmDialog>
  )
}
