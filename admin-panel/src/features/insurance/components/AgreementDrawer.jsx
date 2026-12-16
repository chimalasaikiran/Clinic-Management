import { useState } from 'react'
import FileUploadField from '../../../components/ui/FileUploadField'
import ActionButton from '../../../components/workspace/ActionButton'
import { InfoNote } from '../../../components/workspace/controls'
import Drawer from '../../../components/workspace/Drawer'
import { SelectInput, TextInput } from '../../../components/workspace/FormControls'
import { useApiResource } from '../../../hooks/useApiResource'
import { configApi } from '../../configuration/api'
import { workspaceApi } from '../../workspace/api'
import { BILLING_METHODS, COVERAGE_SERVICES } from '../data/options'
import { validateAgreement } from '../validation'
import { CheckOption, FieldError } from './InsuranceKit'

const toggle = (list, id) => (list.includes(id) ? list.filter((value) => value !== id) : [...list, id])

const valuesOf = (agreement) => ({
  insurerId: agreement?.insurer.id ?? '', tpaId: agreement?.tpa?.id ?? '', reference: agreement?.reference ?? '', startDate: agreement?.startDate ?? '', endDate: agreement?.endDate ?? '',
  branchIds: agreement?.branches.map((branch) => branch.id) ?? [], methods: agreement?.methods ?? [], services: agreement?.coverage ?? [], document: agreement?.document ?? null, file: null,
})

function Checks({ legend, options, selected, onToggle, error }) {
  return (
    <fieldset className="sm:col-span-2">
      <legend className="mb-2 text-xs font-semibold text-on-surface">{legend} <span className="text-danger">*</span></legend>
      <div className="flex flex-wrap gap-x-5 gap-y-2.5">
        {options.map((option) => <CheckOption key={option.id} checked={selected.includes(option.id)} onChange={() => onToggle(option.id)}>{option.label}</CheckOption>)}
      </div>
      <FieldError>{error}</FieldError>
    </fieldset>
  )
}

// Adds a draft agreement, or edits `agreement` while it is still a draft.
export default function AgreementDrawer({ agreement, partners, onClose, onSaved }) {
  const branches = useApiResource(() => workspaceApi.branches(), 'agreement-branches')
  const [values, setValues] = useState(() => valuesOf(agreement))
  const [submitted, setSubmitted] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const errors = submitted ? validateAgreement(values) : {}
  const update = (patch) => setValues((current) => ({ ...current, ...patch }))
  const field = (key) => ({ value: values[key], error: errors[key], onChange: (event) => update({ [key]: event.target.value }) })
  const choices = (type, current) => partners.filter((partner) => partner.type === type && (partner.active || partner.id === current?.id)).map((partner) => ({ value: partner.id, label: partner.name }))

  const save = async (event) => {
    event.preventDefault()
    setSubmitted(true)
    setFailure('')
    if (Object.keys(validateAgreement(values)).length) return
    setPending(true)
    try {
      const document = values.file ? await configApi.uploadAgreement(values.file) : values.document
      update({ file: null, document })
      const body = {
        insurerId: values.insurerId, tpaId: values.tpaId || null, reference: values.reference.trim(), startDate: values.startDate, endDate: values.endDate, documentId: document?.id ?? null,
        branchIds: values.branchIds, methods: values.methods, coverage: values.services, notes: agreement?.notes ?? '',
      }
      onSaved(agreement ? await configApi.updateAgreement(agreement.id, { ...body, version: agreement.version }) : await configApi.createAgreement(body))
    } catch (failed) {
      setFailure(failed.message)
      setPending(false)
    }
  }

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow="Insurance"
      title={agreement ? 'Edit agreement' : 'Add agreement'}
      description="Saved as a draft. Activate it once the signed terms are checked."
      width="max-w-xl"
      footer={
        <div className="flex justify-end gap-2">
          <ActionButton onClick={onClose}>Cancel</ActionButton>
          <ActionButton type="submit" form="agreement-form" variant="primary" disabled={pending}>{pending ? 'Saving…' : 'Save draft'}</ActionButton>
        </div>
      }
    >
      <form id="agreement-form" onSubmit={save} noValidate className="grid gap-4 p-5 sm:grid-cols-2">
        <SelectInput label="Insurance company" required placeholder="Choose the insurer" options={choices('insurer', agreement?.insurer)} {...field('insurerId')} />
        <SelectInput label="TPA" options={[{ value: '', label: 'No TPA (direct with insurer)' }, ...choices('tpa', agreement?.tpa)]} {...field('tpaId')} />
        <div className="sm:col-span-2"><TextInput label="Agreement / reference number" required maxLength={80} {...field('reference')} /></div>
        <TextInput label="Start date" type="date" required {...field('startDate')} />
        <TextInput label="Expiry date" type="date" required min={values.startDate || undefined} {...field('endDate')} />
        <Checks legend="How it is billed" options={BILLING_METHODS} selected={values.methods} onToggle={(id) => update({ methods: toggle(values.methods, id) })} error={errors.methods} />
        <Checks legend="Covered branches" options={(branches.data ?? []).filter((branch) => branch.status === 'active' || values.branchIds.includes(branch.id)).map((branch) => ({ id: branch.id, label: branch.name }))} selected={values.branchIds} onToggle={(id) => update({ branchIds: toggle(values.branchIds, id) })} error={errors.branches ?? branches.error?.message} />
        <Checks legend="Covered services" options={COVERAGE_SERVICES} selected={values.services} onToggle={(id) => update({ services: toggle(values.services, id) })} error={errors.services} />
        <div className="sm:col-span-2">
          <FileUploadField label="Signed agreement" hint="Optional" title={values.document?.fileName ?? 'Upload the signed agreement'} helper="PDF up to 10 MB" accept="application/pdf,.pdf" onFileChange={(file) => update({ file })} />
          <FieldError>{errors.file}</FieldError>
        </div>
        {failure && <InfoNote tone="danger" className="sm:col-span-2"><span role="alert">{failure}</span></InfoNote>}
      </form>
    </Drawer>
  )
}
