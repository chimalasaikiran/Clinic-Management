import { useState } from 'react'
import ActionButton from '../../../components/workspace/ActionButton'
import { CheckRow, InfoNote } from '../../../components/workspace/controls'
import Drawer from '../../../components/workspace/Drawer'
import { SelectInput, TextInput } from '../../../components/workspace/FormControls'
import { useApiResource } from '../../../hooks/useApiResource'
import { insuranceApi } from '../api'
import { POLICY_TYPES, policyRequest, policyValues, RELATIONSHIPS, validatePolicy } from '../claimLogic'

const ELIGIBILITY = [['cashless', 'Eligible for cashless claims'], ['reimbursement', 'Eligible for reimbursement claims']]

// The clinic's partners of one type, keeping the policy's own when the clinic has since turned it off.
const choices = (partners, type, current) => {
  const list = partners.filter((partner) => partner.type === type)
  return (current && !list.some((partner) => partner.id === current.id) ? [current, ...list] : list).map((partner) => ({ value: partner.id, label: partner.name }))
}

// Adds a policy, or edits `policy` when given.
export default function PolicyDrawer({ patient, policy, onClose, onSaved }) {
  const partners = useApiResource(() => insuranceApi.partners(), 'insurance-partners')
  const [values, setValues] = useState(() => ({ ...policyValues(policy), ...(policy ? {} : { holderName: patient.name }) }))
  const [errors, setErrors] = useState({})
  const [failure, setFailure] = useState('')
  const [pending, setPending] = useState(false)
  const field = (key) => ({ value: values[key], error: errors[key], onChange: (event) => setValues((current) => ({ ...current, [key]: event.target.value })) })
  const insurers = choices(partners.data ?? [], 'insurer', policy?.insurer)
  const tpas = choices(partners.data ?? [], 'tpa', policy?.tpa)

  const save = async (event) => {
    event.preventDefault()
    const found = validatePolicy(values)
    setErrors(found)
    setFailure('')
    if (Object.keys(found).length) return
    setPending(true)
    try {
      const body = policyRequest(values)
      if (policy) await insuranceApi.updatePolicy(policy.id, { ...body, version: policy.version })
      else await insuranceApi.createPolicy({ ...body, patientId: patient.id })
      onSaved()
    } catch (failed) {
      setErrors(failed.fieldErrors?.() ?? {})
      setFailure(failed.message)
      setPending(false)
    }
  }

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow="Insurance"
      title={policy ? 'Edit policy' : 'Add insurance policy'}
      description={`${patient.name} · ${patient.mrn}`}
      width="max-w-xl"
      footer={
        <div className="flex justify-end gap-2">
          <ActionButton onClick={onClose}>Cancel</ActionButton>
          <ActionButton type="submit" form="policy-form" variant="primary" disabled={pending}>{pending ? 'Saving…' : 'Save policy'}</ActionButton>
        </div>
      }
    >
      <form id="policy-form" onSubmit={save} noValidate className="grid gap-4 p-5 sm:grid-cols-2">
        {partners.error && <InfoNote tone="danger" className="sm:col-span-2">{partners.error.message} <button type="button" onClick={partners.reload} className="font-semibold underline">Try again</button></InfoNote>}
        {partners.data && !insurers.length && <InfoNote tone="warning" className="sm:col-span-2">No insurers are set up yet. An administrator adds them under Insurance Management.</InfoNote>}
        {policy?.verification === 'verified' && <InfoNote tone="warning" className="sm:col-span-2">This policy is verified. Changing anything except the available cover sets it back to pending.</InfoNote>}
        <SelectInput label="Insurer" required placeholder="Choose the insurer" options={insurers} {...field('insurerId')} />
        <SelectInput label="TPA" options={[{ value: '', label: 'No TPA (direct with insurer)' }, ...tpas]} {...field('tpaId')} />
        <TextInput label="Policy number" required maxLength={60} autoComplete="off" {...field('policyNumber')} />
        <TextInput label="Member ID" maxLength={60} autoComplete="off" {...field('memberId')} />
        <TextInput label="Policyholder name" required maxLength={120} {...field('holderName')} />
        <SelectInput label="Relationship to policyholder" required options={RELATIONSHIPS} {...field('relationship')} />
        <TextInput label="Start date" type="date" required {...field('startDate')} />
        <TextInput label="Expiry date" type="date" required min={values.startDate || undefined} {...field('expiryDate')} />
        <TextInput label="Sum insured (₹)" required inputMode="decimal" {...field('sumInsured')} />
        <TextInput label="Available cover (₹)" inputMode="decimal" hint="If known" {...field('availableCover')} />
        <div className="sm:col-span-2"><SelectInput label="Policy type" required placeholder="Choose the policy type" options={POLICY_TYPES} {...field('policyType')} /></div>
        {ELIGIBILITY.map(([key, label]) => (
          <CheckRow key={key} checked={values[key]} label={label} onChange={(event) => setValues((current) => ({ ...current, [key]: event.target.checked }))}><span className="text-[13px]">{label}</span></CheckRow>
        ))}
        {failure && <InfoNote tone="danger" className="sm:col-span-2"><span role="alert">{failure}</span></InfoNote>}
      </form>
    </Drawer>
  )
}
