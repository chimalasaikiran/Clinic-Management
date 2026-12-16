import { useState } from 'react'
import { icons } from '../../../assets/icons'
import Button from '../../../components/ui/Button'
import FileUploadField from '../../../components/ui/FileUploadField'
import SectionLabel from '../../../components/ui/SectionLabel'
import SelectableCard from '../../../components/ui/SelectableCard'
import SelectField from '../../../components/ui/SelectField'
import TextField from '../../../components/ui/TextField'
import TextLink from '../../../components/ui/TextLink'
import { useApiResource } from '../../../hooks/useApiResource'
import { configApi } from '../../configuration/api'
import LoadingState from '../../patients/components/LoadingState'
import { workspaceApi } from '../../workspace/api'
import { fileSize } from '../claimLogic'
import { BILLING_METHODS, COVERAGE_SERVICES } from '../data/options'
import { draftFrom, insurerKeys, keyOf, lockedKeys, partnerChoices, setupRequest, termsOf, togglePartner, tpaKeys, validateSetup, withAgreement } from '../setupDraft'
import { validateUnlistedPartner } from '../validation'
import { CheckOption, FieldError, Notice } from './InsuranceKit'

const NO_TPA = 'Direct with insurer (no TPA)'
const toggle = (list, id) => (list.includes(id) ? list.filter((value) => value !== id) : [...list, id])

function PartnerPicker({ title, partners, selected, locked, onToggle, onAdd, type, error, required }) {
  const [query, setQuery] = useState('')
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [nameError, setNameError] = useState('')
  const noun = type === 'tpa' ? 'TPA' : 'insurance company'
  const search = query.trim().toLowerCase()
  const shown = partners.filter((partner) => !search || partner.name.toLowerCase().includes(search))

  const add = () => {
    const found = validateUnlistedPartner(name, partners.map((partner) => partner.name))
    setNameError(found)
    if (found) return
    onAdd({ name: name.trim(), type, listed: false })
    setName('')
    setAdding(false)
  }

  return (
    <section className="flex flex-col gap-3" aria-label={title}>
      <SectionLabel title={title} required={required} tag={`${selected.length} selected`} />
      <TextField type="search" aria-label={`Search ${title}`} placeholder="Search by name" startIcon={icons.search} value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="grid gap-2.5 sm:grid-cols-2">
        {shown.map((partner) => (
          <SelectableCard
            key={partner.key}
            role="checkbox"
            title={partner.name}
            description={locked.has(partner.key) ? 'Has an active agreement' : undefined}
            indicator
            selected={selected.includes(partner.key)}
            disabled={locked.has(partner.key)}
            onClick={() => onToggle(partner.key)}
          />
        ))}
      </div>
      {!shown.length && <p className="text-xs text-slate-500">Nothing matches “{query}”. You can add it below.</p>}
      <FieldError>{error}</FieldError>
      {adding ? (
        <div className="flex flex-col gap-3 rounded-xl border border-slate-200 p-4">
          <TextField label={`Name of the ${noun}`} required maxLength={160} value={name} onChange={(event) => setName(event.target.value)} error={nameError} />
          <div className="flex gap-4 text-xs font-semibold">
            <TextLink tone="teal" onClick={add}>Add {noun}</TextLink>
            <TextLink onClick={() => setAdding(false)}>Cancel</TextLink>
          </div>
        </div>
      ) : (
        <TextLink tone="teal" onClick={() => setAdding(true)} className="self-start text-xs font-semibold">+ Add another {noun}</TextLink>
      )}
    </section>
  )
}

function AgreementFields({ insurer, terms, tpas, errors, active, onChange }) {
  const field = (key) => ({ value: terms[key], error: errors[key], onChange: (event) => onChange({ [key]: event.target.value }) })
  const attached = terms.file ?? (terms.document ? { name: terms.document.fileName, size: terms.document.size } : null)

  return (
    <fieldset className="flex flex-col gap-4 rounded-xl border border-slate-200 p-4">
      <legend className="px-1 text-[13px] font-semibold text-slate-900">{insurer.name}</legend>
      {active && <p className="text-xs text-slate-500">This insurer already has an active agreement. Add another only if you are renewing it.</p>}
      <CheckOption checked={terms.later} onChange={() => onChange({ later: !terms.later })}>I will add this agreement later</CheckOption>
      {!terms.later && (
        <>
          <SelectField label="Servicing TPA" options={[NO_TPA, ...tpas.map((tpa) => tpa.name)]} value={tpas.find((tpa) => tpa.key === terms.tpaKey)?.name ?? NO_TPA} onChange={(event) => onChange({ tpaKey: tpas.find((tpa) => tpa.name === event.target.value)?.key ?? '' })} />
          <TextField label="Agreement / reference number" required maxLength={80} {...field('reference')} />
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField label="Agreement start date" type="date" required {...field('startDate')} />
            <TextField label="Agreement expiry date" type="date" required {...field('endDate')} />
          </div>
          <FileUploadField label="Signed agreement" hint="Optional" title="Upload the signed agreement" helper="PDF up to 10 MB" accept="application/pdf,.pdf" onFileChange={(file) => onChange({ file })} />
          <FieldError>{errors.file}</FieldError>
          {attached && !errors.file && <p className="text-xs text-slate-600">{terms.file ? 'Will upload' : 'Attached'}: {attached.name} · {fileSize(attached.size)}</p>}
        </>
      )}
    </fieldset>
  )
}

function CheckGroup({ title, options, selected, onToggle, error }) {
  return (
    <section className="flex flex-col gap-3" aria-label={title}>
      <SectionLabel title={title} required />
      <div className="flex flex-wrap gap-x-5 gap-y-3">
        {options.map((option) => <CheckOption key={option.id} checked={selected.includes(option.id)} onChange={() => onToggle(option.id)}>{option.label}</CheckOption>)}
      </div>
      <FieldError>{error}</FieldError>
    </section>
  )
}

function SetupFields({ saved, branches, submitLabel, footer, onSaved }) {
  const [draft, setDraft] = useState(() => draftFrom(saved, branches))
  const [typed, setTyped] = useState([])
  const [submitted, setSubmitted] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const errors = submitted ? validateSetup(draft) : {}
  const partners = partnerChoices(saved, typed)
  const ofType = (type) => partners.filter((partner) => partner.type === type)
  const locked = lockedKeys(saved)
  const accepting = draft.accepts === 'yes'
  const update = (patch) => setDraft((current) => ({ ...current, ...patch }))
  const onToggle = (key) => setDraft((current) => togglePartner(current, key))
  const onAdd = (partner) => {
    setTyped((current) => [...current, partner])
    setDraft((current) => togglePartner(current, keyOf(partner.type, partner.name)))
  }
  const setTerms = (key, patch) => setDraft((current) => ({ ...current, terms: { ...current.terms, [key]: { ...termsOf(current, key), ...patch } } }))

  const submit = async (event) => {
    event.preventDefault()
    setSubmitted(true)
    setFailure('')
    if (Object.keys(validateSetup(draft)).length) return
    setPending(true)
    try {
      const documentIds = {}
      for (const key of accepting ? withAgreement(draft) : []) {
        const { file } = termsOf(draft, key)
        if (!file) continue
        const document = await configApi.uploadAgreement(file)
        documentIds[key] = document.id
        // Kept, so trying again after a failure does not upload the same file twice.
        setTerms(key, { file: null, document })
      }
      await configApi.saveInsuranceSetup(setupRequest(draft, partners, documentIds))
      onSaved()
    } catch (failed) {
      setFailure(failed.message)
      setPending(false)
    }
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-7 pt-7">
      <section className="flex flex-col gap-3">
        <SectionLabel title="Does your clinic accept insurance?" required />
        <div role="radiogroup" aria-label="Does your clinic accept insurance?" className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <SelectableCard title="Yes, we accept insurance" description="Add your insurers, TPAs and agreements" indicator selected={accepting} onClick={() => update({ accepts: 'yes' })} />
          <SelectableCard title="No, not at the moment" description="You can turn it on later" indicator selected={draft.accepts === 'no'} onClick={() => update({ accepts: 'no' })} />
        </div>
        <FieldError>{errors.accepts}</FieldError>
      </section>

      {accepting && (
        <>
          <PartnerPicker title="Insurance companies" required type="insurer" partners={ofType('insurer')} selected={insurerKeys(draft)} locked={locked} onToggle={onToggle} onAdd={onAdd} error={errors.insurers} />
          <PartnerPicker title="TPAs" type="tpa" partners={ofType('tpa')} selected={tpaKeys(draft)} locked={locked} onToggle={onToggle} onAdd={onAdd} />

          {insurerKeys(draft).length > 0 && (
            <section className="flex flex-col gap-4" aria-label="Agreements">
              <SectionLabel title="Agreements" tag={`${withAgreement(draft).length} to add`} />
              {insurerKeys(draft).map((key) => (
                <AgreementFields key={key} insurer={partners.find((partner) => partner.key === key)} active={locked.has(key)} terms={termsOf(draft, key)} tpas={ofType('tpa').filter((tpa) => draft.keys.includes(tpa.key))} errors={errors.terms?.[key] ?? {}} onChange={(patch) => setTerms(key, patch)} />
              ))}
            </section>
          )}

          {withAgreement(draft).length > 0 && (
            <>
              <CheckGroup title="How insurance is billed" options={BILLING_METHODS} selected={draft.methods} onToggle={(id) => update({ methods: toggle(draft.methods, id) })} error={errors.methods} />
              <CheckGroup title="Branches that accept insurance" options={branches.map((branch) => ({ id: branch.id, label: branch.name }))} selected={draft.branchIds} onToggle={(id) => update({ branchIds: toggle(draft.branchIds, id) })} error={errors.branches} />
              <CheckGroup title="Services covered" options={COVERAGE_SERVICES} selected={draft.services} onToggle={(id) => update({ services: toggle(draft.services, id) })} error={errors.services} />
              <p className="text-[11px] leading-4 text-slate-500">These apply to every agreement above. You can change each agreement separately from Insurance Management.</p>
            </>
          )}
          <Notice title="For your clinic, not a patient’s policy">Agreements are saved as drafts until you confirm them. Patient policies are added later, on each patient’s record.</Notice>
        </>
      )}

      <div className="flex flex-col gap-3.5 border-t border-slate-200/70 pt-5">
        <FieldError>{failure || (Object.keys(errors).length > 0 && 'Check the highlighted answers above.')}</FieldError>
        <Button type="submit" fullWidth disabled={pending} trailing={<img src={icons.arrowRight} alt="" />}>{pending ? 'Saving…' : submitLabel}</Button>
        {footer}
      </div>
    </form>
  )
}

// Asks how the clinic works with insurance and saves the answers against the signed-in clinic. Used by the
// registration wizard and by Insurance Management.
export default function InsuranceSetupForm(props) {
  const { data, error, loading, reload } = useApiResource(async () => {
    const [saved, branches] = await Promise.all([configApi.insurance(), workspaceApi.branches()])
    return { saved, branches: branches.filter((branch) => branch.status === 'active') }
  }, 'insurance-setup')
  if (!data) return <div className="pt-7"><LoadingState label="Loading your insurance setup…" error={loading ? null : error} onRetry={reload} /></div>
  return <SetupFields {...props} saved={data.saved} branches={data.branches} />
}
