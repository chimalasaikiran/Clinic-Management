import { useMemo, useState } from 'react'
import { AlertTriangle, BadgeCheck, CheckCircle2, Landmark, Lock, ShieldCheck } from 'lucide-react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import ActionButton from '../../../components/workspace/ActionButton'
import { InfoNote, Toggle } from '../../../components/workspace/controls'
import { SelectInput, TextInput } from '../../../components/workspace/FormControls'
import StatusPill from '../../../components/workspace/StatusPill'
import WorkspacePage from '../../../components/workspace/WorkspacePage'
import { pathFor, ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import { useAuth } from '../../auth/context/useAuth'
import { abhaApi, scanShareApi } from '../../abha/abhaApi'
import AbhaJourney from '../../abha/AbhaJourney'
import { ALREADY_LINKED, lockedFields, valuesFromProfile } from '../../abha/abhaRules'
import { cn } from '../../../lib/cn'
import { formValuesFromPatient, patientPayload, toPatientView } from '../adapters'
import { branchesApi, patientsApi } from '../api'
import { ledgerSummary } from '../billing'
import FormSection from '../components/FormSection'
import LoadingState from '../components/LoadingState'
import PatientNotFound from '../components/PatientNotFound'
import { KeyValueRows } from '../components/parts'
import { usePatient } from '../context/usePatient'
import { usePatientLedger } from '../../billing/usePatientLedger'
import { leadsApi } from '../../growth/leadsApi'
import { useLead } from '../../growth/useLeads'
import { BLOOD_GROUPS, CONSULT_LANGUAGES, INTAKE_UNITS, RELATIONSHIPS, TITLE_PREFIXES } from '../data/patients'
import { ageFrom, digitsOf, formatDate, formatINR, localToday } from '../format'
import { validatePatient } from '../validation'

const BLANK = {
  title: '', fullName: '', alias: '', aadhaarLast4: '', mobile: '', altMobile: '', email: '', house: '', area: '', city: '', state: '', pin: '',
  dob: '', gender: '', bloodGroup: '', language: 'English', emergencyName: '', emergencyRelation: '', emergencyPhone: '',
  whatsapp: true, sms: true, branchId: '', intakeUnit: INTAKE_UNITS[0], abha: '', mobileVerified: false,
}

// API field names to form field names, so server validation errors appear under the right input.
const FORM_FIELDS = { pinCode: 'pin', dateOfBirth: 'dob', abhaNumber: 'abha', addressLine: 'house', homeBranchId: 'branchId', notifyWhatsapp: 'whatsapp', notifySms: 'sms' }
const formErrors = (error) => Object.fromEntries(Object.entries(error.fieldErrors()).map(([field, message]) => [FORM_FIELDS[field] ?? field, message]))

export default function RegisterPatientPage() {
  const { patientId } = useParams()
  const [search] = useSearchParams()
  const fromLead = search.get('fromLead')
  const fromShare = search.get('fromShare')
  if (!patientId && fromLead) return <RegisterFromLead leadId={fromLead} />
  if (!patientId && fromShare) return <RegisterFromShare shareId={fromShare} />
  return <RegisterOrEdit patientId={patientId} />
}

// Registration opened from a lead's conversion: the lead's details are filled in, and saving converts it.
function RegisterFromLead({ leadId }) {
  const { lead, loading, error, reload } = useLead(leadId)
  if (loading || error) {
    return (
      <WorkspacePage>
        <LoadingState label="Loading lead…" error={error} onRetry={reload} />
      </WorkspacePage>
    )
  }
  return <PatientForm key={lead.id} lead={lead} />
}

// Registration of a Scan & Share entry held for the desk: what the patient shared is filled in, and only what it lacked
// is typed.
function RegisterFromShare({ shareId }) {
  const { data: share, error, reload } = useApiResource(() => scanShareApi.detail(shareId), `share:${shareId}`)
  if (!share) {
    return (
      <WorkspacePage>
        <LoadingState label="Loading the shared profile…" error={error} onRetry={reload} />
      </WorkspacePage>
    )
  }
  return <PatientForm key={share.id} share={share} />
}

function RegisterOrEdit({ patientId }) {
  const { patient: editing, loading, refresh } = usePatient()
  if (patientId && loading) {
    return (
      <WorkspacePage>
        <LoadingState label="Loading patient record…" />
      </WorkspacePage>
    )
  }
  if (patientId && !editing) {
    return (
      <WorkspacePage>
        <PatientNotFound />
      </WorkspacePage>
    )
  }
  return <PatientForm key={editing?.id ?? 'new'} editing={editing} refresh={refresh} />
}

function initialValues({ editing, lead, share }) {
  if (editing) return formValuesFromPatient(editing.record, BLANK)
  if (lead) return { ...BLANK, fullName: lead.name, mobile: lead.phone, email: lead.email, branchId: lead.branchId }
  if (share?.profile) return { ...valuesFromProfile(BLANK, share.profile, localToday()), branchId: share.branchId, intakeUnit: BLANK.intakeUnit }
  return BLANK
}

function PatientForm({ editing, refresh, lead, share }) {
  const navigate = useNavigate()
  const { can } = useAuth()
  const [values, setValues] = useState(() => initialValues({ editing, lead, share }))
  // A verified ABHA chosen in the ABHA journey: saving registers from it, and its name, date of birth and gender are
  // read only (ABDM M1 screen rule).
  const [abhaFlow, setAbhaFlow] = useState(null)
  const [journey, setJourney] = useState(false)
  const verifiedProfile = abhaFlow?.profile ?? share?.profile ?? null
  const locked = lockedFields(verifiedProfile)
  const editingAbha = useApiResource(() => (editing ? abhaApi.forPatient(editing.id) : Promise.resolve(null)), `abha-edit:${editing?.id ?? 'new'}`)
  const verifiedOnRecord = editingAbha.data?.current ?? null
  const [submitted, setSubmitted] = useState(false)
  const [saving, setSaving] = useState(false)
  const [serverErrors, setServerErrors] = useState({})
  const [formError, setFormError] = useState('')
  const [dismissedMatch, setDismissedMatch] = useState(null)

  const branches = useApiResource(() => branchesApi.list(), 'branches')
  const branchOptions = (branches.data ?? []).filter((branch) => branch.status === 'active' || branch.id === values.branchId)
  // Until someone picks a branch, the first one is the registration branch.
  const branchId = values.branchId || branchOptions[0]?.id || ''

  const mobileDigits = digitsOf(values.mobile).slice(-10)
  const matches = useApiResource(() => (mobileDigits.length === 10 ? patientsApi.duplicates(mobileDigits, editing?.id) : Promise.resolve([])), mobileDigits)
  const matchCount = matches.data?.length ?? 0
  const duplicate = useMemo(() => (matches.data?.[0] ? toPatientView(matches.data[0]) : undefined), [matches.data])
  const duplicateResolved = !duplicate || dismissedMatch === duplicate.id
  const errors = submitted ? { ...validatePatient(values, { duplicateResolved, today: localToday() }), ...serverErrors } : {}
  const branchName = branchOptions.find((branch) => branch.id === branchId)?.name ?? 'Choose a branch'

  const set = (name, value) => {
    setValues((current) => ({ ...current, [name]: value }))
    setServerErrors((current) => ({ ...current, [name]: undefined }))
  }
  const update = (event) => set(event.target.name, event.target.value)
  const duplicateBooks = usePatientLedger(duplicate?.id)
  const duplicateLedger = duplicate ? ledgerSummary(duplicateBooks) : null

  const handleSubmit = async (event) => {
    event.preventDefault()
    setSubmitted(true)
    setFormError('')
    setServerErrors({})
    if (Object.keys(validatePatient(values, { duplicateResolved, today: localToday() })).length) return
    setSaving(true)
    try {
      const body = patientPayload({ ...values, branchId })
      const confirmedNotDuplicate = dismissedMatch === duplicate?.id
      if (lead) {
        await leadsApi.convertToNewPatient(lead.id, { ...body, confirmedNotDuplicate, leadVersion: lead.version })
        navigate(pathFor(ROUTES.lead, { leadId: lead.id }))
        return
      }
      const saved = editing
        ? await patientsApi.update(editing.id, { ...body, version: editing.version })
        : share
          ? await scanShareApi.register(share.id, { ...body, confirmedNotDuplicate })
          : abhaFlow
            ? await abhaApi.register(abhaFlow.id, { ...body, confirmedNotDuplicate })
            : await patientsApi.create({ ...body, confirmedNotDuplicate })
      if (editing) await refresh()
      navigate(pathFor(ROUTES.patientHub, { patientId: saved.id }))
    } catch (error) {
      setSaving(false)
      if (error.code === 'POSSIBLE_DUPLICATE') {
        matches.reload()
        setFormError(error.message)
      } else if (error.code === 'ABHA_ALREADY_LINKED') {
        setFormError(`${ALREADY_LINKED}${error.details?.[0]?.issue ? ` ${error.details[0].issue}.` : ''}`)
      } else if (error.code === 'VALIDATION_FAILED') {
        setServerErrors(formErrors(error))
        setFormError('Some fields need attention.')
      } else {
        setFormError(error.message)
      }
    }
  }

  return (
    <WorkspacePage>
      <nav aria-label="Breadcrumb" className="mb-2 flex items-center gap-1.5 text-xs text-outline">
        <Link to={ROUTES.patients} className="hover:text-on-surface">Patients</Link>›
        <span className="font-medium text-on-surface">{editing ? 'Edit patient' : share ? 'Register from Scan & Share' : 'Register patient'}</span>
      </nav>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-2xl">
          <h1 className="flex flex-wrap items-center gap-3 text-[28px] leading-9 font-bold tracking-tight">
            {editing ? `Edit ${editing.name}` : 'Register patient'}
            <StatusPill tone="success" className="text-[11px]">PT-Master Scope Active</StatusPill>
          </h1>
          <p className="mt-1 text-sm text-on-surface-variant">Create an authoritative organization-level patient record that syncs across all clinic branches, appointments, and care workflows.</p>
        </div>
        <InfoNote tone="brand" icon={ShieldCheck} className="max-w-xs">
          <strong className="text-on-surface">{branchName}</strong>
          <br />Multi-Branch Synchronization Active
        </InfoNote>
      </div>

      {share && (
        <InfoNote tone="brand" icon={BadgeCheck} className="mb-5">
          <strong className="text-on-surface">Shared at counter {share.counter.counterId} · token {share.tokenNumber}</strong>
          <br />{share.heldReason ?? 'The shared profile is filled in.'} What the patient shared cannot be changed here; fill in only what is missing.
        </InfoNote>
      )}
      {lead && (
        <InfoNote tone="brand" icon={Landmark} className="mb-5">
          <strong className="text-on-surface">Registering from lead {lead.number} · {lead.name}</strong>
          <br />Saving registers this patient and converts the lead in one step. No appointment is booked.
        </InfoNote>
      )}
      <form onSubmit={handleSubmit} noValidate className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex flex-col gap-5">
          <FormSection number="01" title="Patient identity" tag="Authoritative Master Identity">
            <div className="grid gap-4 rounded-md border border-slate-200 bg-surface-lowest p-4 sm:grid-cols-2">
              <div>
                <p className="text-[10px] font-semibold tracking-wide text-outline uppercase">Permanent master ID (MRN)</p>
                <p className="mt-1 flex items-center gap-2 text-xl font-bold">
                  {editing ? editing.mrn : 'Issued on save'}
                  <StatusPill tone="success"><Lock className="size-3" aria-hidden="true" />Auto-reserved</StatusPill>
                </p>
              </div>
              <AbhaField
                values={values}
                update={update}
                error={errors.abha}
                verified={verifiedProfile}
                fromShare={Boolean(share)}
                verifiedOnRecord={verifiedOnRecord}
                canVerify={!editing && !lead && !share && can('patients.create')}
                onVerify={() => setJourney(true)}
                onRemove={() => { setAbhaFlow(null); set('abha', '') }}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-[160px_1fr]">
              <SelectInput label="Title prefix" name="title" required value={values.title} onChange={update} error={errors.title} placeholder="Select" options={TITLE_PREFIXES} />
              <TextInput label="Full legal name" name="fullName" required value={values.fullName} onChange={update} error={errors.fullName} readOnly={locked.fullName} className={locked.fullName ? 'bg-surface-low' : undefined} hint={locked.fullName ? 'From the ABHA; cannot be changed here' : 'Matches Indian Government ID records (Aadhaar / Voter ID / Passport)'} />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <TextInput label="Preferred name / alias" name="alias" value={values.alias} onChange={update} placeholder="Known as, nickname, or clinical alias" hint="Optional" />
              <TextInput label="Aadhaar card reference (last 4 digits)" name="aadhaarLast4" inputMode="numeric" maxLength={4} prefix="" value={values.aadhaarLast4} onChange={update} error={errors.aadhaarLast4} hint="Last 4 digits only" />
            </div>
          </FormSection>

          <FormSection number="02" title="Contact information" tag="Primary Communication Matrix">
            <div className="grid items-start gap-4 sm:grid-cols-[1fr_auto]">
              <TextInput label="Primary mobile number" name="mobile" required prefix="+91" inputMode="tel" value={values.mobile} onChange={update} error={errors.mobile} hint="Critical identifier: used for OTP triage verification and multi-branch lookup." />
              <ActionButton className="mt-6" disabled title="The SMS OTP gateway is not connected in this build">Verify via SMS OTP</ActionButton>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <TextInput label="Alternate phone / WhatsApp number" name="altMobile" prefix="+91" value={values.altMobile} onChange={update} error={errors.altMobile} />
              <TextInput label="Email address" name="email" type="email" value={values.email} onChange={update} error={errors.email} />
            </div>
            <p className="text-[11px] font-semibold tracking-wide text-on-surface-variant uppercase">Residential address</p>
            <TextInput label="House / flat / building / floor" name="house" value={values.house} onChange={update} />
            <div className="grid gap-4 sm:grid-cols-4">
              <TextInput label="Area / colony / landmark" name="area" value={values.area} onChange={update} className="sm:col-span-2" />
              <TextInput label="City" name="city" value={values.city} onChange={update} />
              <TextInput label="State" name="state" value={values.state} onChange={update} />
            </div>
            <TextInput label="PIN code" name="pin" required inputMode="numeric" maxLength={6} value={values.pin} onChange={update} error={errors.pin} className="sm:max-w-40" />
          </FormSection>

          <FormSection number="03" title="Demographics" tag="Clinical Stratification">
            <div className="grid gap-4 sm:grid-cols-2">
              <TextInput label="Date of birth" name="dob" type="date" required value={values.dob} onChange={update} error={errors.dob} readOnly={locked.dob} className={locked.dob ? 'bg-surface-low' : undefined} hint={locked.dob ? 'From the ABHA' : verifiedProfile?.yearOfBirth ? `The ABHA gives the year ${verifiedProfile.yearOfBirth}; enter the day and month in that year.` : values.dob && values.dob <= localToday() ? `Age ${ageFrom(values.dob, localToday())} yrs` : undefined} />
              <fieldset>
                <legend className="mb-1.5 text-[13px] font-semibold text-slate-800">Gender at birth <span className="text-rose-500">*</span>{locked.gender && <span className="ml-2 text-[11px] font-normal text-outline">From the ABHA</span>}</legend>
                <div className="grid grid-cols-3 gap-2">
                  {['Male', 'Female', 'Other'].map((option) => (
                    <label key={option} className={cn('flex h-10 items-center justify-center gap-2 rounded-md border text-[13px]', locked.gender ? 'cursor-not-allowed' : 'cursor-pointer', values.gender === option ? 'border-brand bg-teal-50 font-semibold text-brand' : 'border-slate-200', locked.gender && values.gender !== option && 'opacity-50')}>
                      <input type="radio" name="gender" value={option} checked={values.gender === option} onChange={update} disabled={locked.gender} className="sr-only" />
                      {option}
                    </label>
                  ))}
                </div>
                {errors.gender && <p role="alert" className="mt-1 text-xs text-rose-600">{errors.gender}</p>}
              </fieldset>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <SelectInput label="Blood group" name="bloodGroup" value={values.bloodGroup} onChange={update} placeholder="Select blood group" options={BLOOD_GROUPS} />
              <SelectInput label="Preferred consultation language" name="language" value={values.language} onChange={update} options={CONSULT_LANGUAGES} />
            </div>
          </FormSection>

          <FormSection number="04" title="Emergency contact & communication" tag="Safety Escort Protocol">
            <div className="grid gap-4 sm:grid-cols-3">
              <TextInput label="Emergency contact person" name="emergencyName" value={values.emergencyName} onChange={update} />
              <SelectInput label="Relationship" name="emergencyRelation" value={values.emergencyRelation} onChange={update} placeholder="Select" options={RELATIONSHIPS} />
              <TextInput label="Contact phone number" name="emergencyPhone" value={values.emergencyPhone} onChange={update} error={errors.emergencyPhone} />
            </div>
            <div className="divide-y divide-slate-100 rounded-md border border-slate-200 bg-surface-lowest">
              {[
                ['whatsapp', 'WhatsApp clinical updates & prescriptions', 'Auto-dispatch digital lab bills, appointment reminders, and follow-up slips via official WhatsApp API.'],
                ['sms', 'SMS vital alerts & billing OTPs', 'High-priority transaction receipts and admission confirmation SMS.'],
              ].map(([name, title, detail]) => (
                <div key={name} className="flex items-center justify-between gap-4 p-3">
                  <div>
                    <p className="text-[13px] font-semibold">{title}</p>
                    <p className="text-xs text-on-surface-variant">{detail}</p>
                  </div>
                  <Toggle checked={values[name]} onChange={(next) => set(name, next)} label={title} />
                </div>
              ))}
            </div>
          </FormSection>

          <FormSection number="05" title="Registration context & branch attribution" tag="Multi-Clinic Sync Engine">
            <div className="grid gap-4 sm:grid-cols-2">
              <SelectInput label="Originating registration branch" name="branchId" required value={branchId} onChange={update} error={errors.branchId} placeholder={branches.loading ? 'Loading branches…' : 'Select'} options={branchOptions.map((branch) => ({ value: branch.id, label: branch.name }))} />
              <SelectInput label="Initial intake clinical unit" name="intakeUnit" value={values.intakeUnit} onChange={update} options={INTAKE_UNITS} />
            </div>
            <InfoNote tone="brand" icon={Landmark}>
              <strong className="text-brand">Organization-level master sync active</strong>
              <br />This master record will be instantly accessible across all branches without creating duplicate files or fractured ledger histories.
            </InfoNote>
          </FormSection>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white p-4">
            {formError || errors.duplicate ? <p role="alert" className="text-xs text-rose-600">{formError || errors.duplicate}</p> : <p className="text-xs text-outline">Required fields are marked with *</p>}
            <div className="flex gap-2">
              <ActionButton to={editing ? pathFor(ROUTES.patientHub, { patientId: editing.id }) : ROUTES.patients}>Cancel</ActionButton>
              <ActionButton variant="primary" type="submit" disabled={saving}>{saving ? 'Saving…' : editing ? 'Save changes' : abhaFlow || share ? 'Register and link ABHA' : 'Register patient'}</ActionButton>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-5">
          <section className={cn('rounded-lg border p-5', duplicate ? 'border-amber-300 bg-amber-50/60' : 'border-slate-200 bg-white')}>
            <header className="mb-3 flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-base font-semibold">
                {duplicate ? <AlertTriangle className="size-4 text-amber-600" aria-hidden="true" /> : <CheckCircle2 className="size-4 text-brand" aria-hidden="true" />}
                Duplicate Detection Engine
              </h2>
              <StatusPill tone={duplicate ? 'warning' : 'success'}>{duplicate ? `${matchCount} match alert` : 'No matches'}</StatusPill>
            </header>
            {duplicate ? (
              <>
                <p className="mb-3 text-xs text-on-surface-variant">Queried: <strong className="font-mono text-on-surface">+91 {mobileDigits}</strong> · {matchCount} registered with this number</p>
                <div className="rounded-md border border-slate-200 bg-white p-3">
                  <p className="text-sm font-semibold">{duplicate.name} <span className="font-mono text-[11px] font-normal text-on-surface-variant">{duplicate.mrn}</span></p>
                  <p className="mb-2 text-[11px] text-on-surface-variant">{duplicate.age} yrs · {duplicate.gender}</p>
                  <KeyValueRows rows={[['Registered branch', duplicate.branch], ['Last clinical visit', duplicate.lastVisit ? formatDate(duplicate.lastVisit) : 'None'], ['Existing ledger balance', `${formatINR(duplicateLedger.outstanding, 2)} (${duplicateLedger.outstanding ? 'Due' : 'Settled'})`]]} />
                </div>
                <div className="mt-3 flex flex-col gap-2">
                  <ActionButton variant="primary" to={pathFor(ROUTES.patientHub, { patientId: duplicate.id })}>View Existing Patient Record</ActionButton>
                  <ActionButton onClick={() => setDismissedMatch(duplicate.id)} disabled={dismissedMatch === duplicate.id}>
                    {dismissedMatch === duplicate.id ? 'Confirmed — not a duplicate' : 'Not a duplicate — Continue Registration'}
                  </ActionButton>
                </div>
              </>
            ) : (
              <p className="text-xs leading-5 text-on-surface-variant">Enter the primary mobile number. Existing patients with the same number are matched here before a new MRN is issued.</p>
            )}
          </section>

          <section className="rounded-lg border border-slate-200 bg-white p-5">
            <h2 className="mb-3 flex items-center gap-2 text-base font-semibold"><ShieldCheck className="size-4 text-brand" aria-hidden="true" />Master Data Governance</h2>
            <ul className="flex flex-col gap-3 text-xs leading-5 text-on-surface-variant">
              <li><strong className="text-on-surface">Zero Duplicate Record Policy</strong><br />Enforces a single patient ledger across billing, diagnostics, and appointments.</li>
              <li><strong className="text-on-surface">One ABHA per record</strong><br />A verified ABHA already on another record opens that record instead of a new one.</li>
              <li><strong className="text-on-surface">Immutable Audit Log</strong><br />Registration attributed to the signed-in user with timestamp.</li>
            </ul>
          </section>
        </div>
      </form>
      {journey && (
        <AbhaJourney
          prefill={{ beneficiaryName: values.fullName, mobile: values.mobile }}
          onClose={() => setJourney(false)}
          onLinked={(patientId) => navigate(pathFor(ROUTES.patientHub, { patientId }))}
          onUse={(flow) => {
            setAbhaFlow(flow)
            setValues((current) => valuesFromProfile(current, flow.profile, localToday()))
            setServerErrors({})
            setJourney(false)
          }}
        />
      )}
    </WorkspacePage>
  )
}

// The ABHA on the form: a verified one (read only), one typed by hand, or the way to create or verify one.
function AbhaField({ values, update, error, verified, fromShare, verifiedOnRecord, canVerify, onVerify, onRemove }) {
  if (verified || verifiedOnRecord) {
    const number = verified?.abhaNumber ?? verifiedOnRecord.abhaNumber
    const address = verified?.abhaAddress ?? verifiedOnRecord.abhaAddress
    return (
      <div>
        <p className="text-[13px] font-semibold text-slate-800">ABDM national health ID (ABHA)</p>
        <p className="mt-1 flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-semibold">{number}</span>
          <StatusPill tone="success"><BadgeCheck className="size-3" aria-hidden="true" />Verified with ABDM</StatusPill>
        </p>
        {address && <p className="text-xs text-on-surface-variant">{address}</p>}
        {verifiedOnRecord ? (
          <p className="mt-1 text-xs text-outline">Manage the ABHA from the patient overview.</p>
        ) : !fromShare && (
          <button type="button" onClick={onRemove} className="mt-1 text-xs font-semibold text-brand hover:underline">Register without this ABHA</button>
        )}
      </div>
    )
  }
  return (
    <div>
      <TextInput label="ABDM national health ID (ABHA)" name="abha" value={values.abha} onChange={update} error={error} placeholder="14-0000-0000-0000" hint="Optional. A number typed here is not verified." />
      {canVerify && <ActionButton size="sm" variant="soft" className="mt-2" onClick={onVerify}>Create or verify ABHA</ActionButton>}
    </div>
  )
}
