import { useEffect, useState } from 'react'
import { CheckCircle2, Circle, ExternalLink } from 'lucide-react'
import ActionButton from '../../components/workspace/ActionButton'
import { CheckRow, RadioCard } from '../../components/workspace/controls'
import Drawer from '../../components/workspace/Drawer'
import { TextInput } from '../../components/workspace/FormControls'
import { Banner } from '../../components/workspace/RecordKit'
import StatusPill from '../../components/workspace/StatusPill'
import { pathFor, ROUTES } from '../../config/routes'
import { useApiResource } from '../../hooks/useApiResource'
import { cn } from '../../lib/cn'
import { useAuth } from '../auth/context/useAuth'
import { abhaApi } from './abhaApi'
import {
  AADHAAR_INVALID,
  abhaAddressRules,
  ALREADY_LINKED,
  GENDER_TEXT,
  isAadhaar,
  isAbhaNumber,
  isMobile,
  isOtp,
  maskAadhaar,
  MOBILE_INVALID,
  RESEND_LIMIT_MESSAGE,
} from './abhaRules'

const ROUTE_OPTIONS = [
  { id: 'create_aadhaar', title: 'Create a new ABHA with Aadhaar', detail: 'For a patient who has no ABHA. An OTP goes to the mobile linked to their Aadhaar.' },
  { id: 'login_aadhaar', title: 'Find the ABHA on an Aadhaar number', detail: 'An OTP goes to the Aadhaar-linked mobile; every ABHA on that Aadhaar is shown.' },
  { id: 'login_abha_number', title: 'Verify an ABHA number', detail: 'The patient tells you their 14-digit ABHA number.' },
  { id: 'login_abha_address', title: 'Verify an ABHA address', detail: 'The patient tells you an address such as name@abdm.' },
  { id: 'find_mobile', title: 'Find a forgotten ABHA by mobile number', detail: 'Lists the ABHAs on the patient’s mobile before any OTP is sent.' },
]

const METHOD_TEXT = { aadhaar: 'OTP to the Aadhaar-linked mobile', abdm: 'OTP to the ABHA-linked mobile' }
const digits = (value) => value.replace(/\D/g, '')
const fmtDate = (iso) => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—')

// Runs an action, keeping the latest flow and showing ABDM's message as it came.
function useRunner(setFlow) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const run = async (action) => {
    setBusy(true)
    setError(null)
    try {
      const result = await action()
      if (result?.id && result?.step) setFlow(result)
      return result
    } catch (failure) {
      setError(failure)
      return null
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, setError, run }
}

function ErrorLine({ error }) {
  if (!error) return null
  return <p role="alert" className="text-xs font-medium text-danger">{error.message}</p>
}

// ─── Consent (shown word for word before the Aadhaar number is sent) ─────────

function ConsentStep({ beneficiary, busy, onBack, onAgree, actionLabel }) {
  const text = useApiResource(() => abhaApi.consent(), 'abha-consent')
  const [terms, setTerms] = useState(false)
  const [ticks, setTicks] = useState({})
  const [worker, setWorker] = useState(false)
  const [patientOk, setPatientOk] = useState(false)
  if (!text.data) return text.error ? <ErrorLine error={text.error} /> : <p className="text-xs text-on-surface-variant">Loading the consent text…</p>
  const consent = text.data
  const required = consent.declarations.filter((item) => item.required)
  const ready = terms && required.every((item) => ticks[item.id]) && worker && patientOk && beneficiary
  const answer = {
    agreedToTerms: terms,
    declarations: Object.fromEntries(consent.declarations.map((item) => [item.id, Boolean(ticks[item.id])])),
    workerConfirmed: worker,
    beneficiaryConfirmed: patientOk,
    language: 'en',
    beneficiaryName: beneficiary,
  }

  return (
    <div className="space-y-4">
      <div>
        <p className="mb-1.5 text-[13px] font-semibold">Terms and conditions</p>
        <div className="max-h-48 overflow-y-auto rounded-md border border-slate-200 bg-surface-lowest p-3 text-xs leading-5 text-on-surface-variant">{consent.terms}</div>
        <CheckRow checked={terms} onChange={() => setTerms(!terms)} label="I agree">
          <p className="text-[13px] font-semibold">I agree</p>
        </CheckRow>
      </div>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-[13px] font-semibold">Declarations</legend>
        {consent.declarations.map((item) => (
          <CheckRow key={item.id} checked={Boolean(ticks[item.id])} disabled={!item.required} lockedChecked={false} onChange={() => setTicks({ ...ticks, [item.id]: !ticks[item.id] })} label={item.text}>
            <p className="text-xs leading-5">{item.text}</p>
            {!item.required && <p className="mt-1 text-[11px] text-outline">Not offered here: ABHA is created with Aadhaar only.</p>}
          </CheckRow>
        ))}
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-[13px] font-semibold">Confirmations</legend>
        <CheckRow checked={worker} onChange={() => setWorker(!worker)} label="Healthcare worker confirmation">
          <p className="text-xs leading-5">{consent.workerConfirmation.replace('{worker}', consent.worker)}</p>
        </CheckRow>
        {beneficiary ? (
          <CheckRow checked={patientOk} onChange={() => setPatientOk(!patientOk)} label="Beneficiary confirmation">
            <p className="text-xs leading-5">{consent.beneficiaryConfirmation.replace('{beneficiary}', beneficiary)}</p>
          </CheckRow>
        ) : (
          <Banner tone="warning">Enter the patient’s name on the registration form first; the consent names them.</Banner>
        )}
      </fieldset>
      <div className="flex justify-between gap-2">
        <ActionButton onClick={onBack} disabled={busy}>Back</ActionButton>
        <ActionButton variant="primary" disabled={!ready || busy} onClick={() => onAgree(answer)}>{busy ? 'Sending…' : actionLabel}</ActionButton>
      </div>
    </div>
  )
}

// ─── Start ───────────────────────────────────────────────────────────────────

function StartStep({ initialRoute, patient, prefill, runner }) {
  const [route, setRoute] = useState(initialRoute)
  const [aadhaar, setAadhaar] = useState('')
  const [abhaNumber, setAbhaNumber] = useState('')
  const [otpSystem, setOtpSystem] = useState('abdm')
  const [abhaAddress, setAbhaAddress] = useState('')
  const [mobile, setMobile] = useState(digits(prefill?.mobile ?? patient?.mobile ?? '').slice(-10))
  const [problem, setProblem] = useState(null)
  const [consenting, setConsenting] = useState(false)
  const { busy, error, run } = runner
  const base = { patientId: patient?.id ?? null }

  const start = (body) => run(async () => {
    const flow = await abhaApi.start({ ...base, ...body })
    setAadhaar('')
    return flow
  })

  const proceed = (event) => {
    event.preventDefault()
    setProblem(null)
    if (route === 'create_aadhaar' || route === 'login_aadhaar') {
      // The field refuses anything but 12 digits on the screen, and no call is sent.
      if (!isAadhaar(aadhaar)) return setProblem(AADHAAR_INVALID)
      if (route === 'create_aadhaar') return setConsenting(true)
      return start({ kind: 'login_aadhaar', aadhaar })
    }
    if (route === 'login_abha_number') {
      if (!isAbhaNumber(abhaNumber)) return setProblem('An ABHA number has 14 digits.')
      return start({ kind: route, abhaNumber: digits(abhaNumber), otpSystem })
    }
    if (route === 'login_abha_address') {
      if (!/^[A-Za-z0-9._]{1,40}@[a-z]{2,10}$/.test(abhaAddress.trim())) return setProblem('Enter the full ABHA address, for example name@abdm.')
      return start({ kind: route, abhaAddress: abhaAddress.trim() })
    }
    if (!isMobile(mobile)) return setProblem(MOBILE_INVALID)
    return start({ kind: 'find_mobile', mobile })
  }

  if (consenting) {
    const beneficiary = (patient?.fullName ?? prefill?.beneficiaryName ?? '').trim()
    return (
      <div className="space-y-3">
        <p className="text-xs text-on-surface-variant">Aadhaar <span className="font-mono">{maskAadhaar(aadhaar)}</span>. Read the consent to the patient. Nothing is sent to ABDM until it is recorded.</p>
        <ConsentStep beneficiary={beneficiary} busy={busy} onBack={() => setConsenting(false)} actionLabel="Agree and send OTP" onAgree={(consent) => start({ kind: 'create_aadhaar', aadhaar, consent })} />
        <ErrorLine error={error} />
      </div>
    )
  }

  return (
    <form onSubmit={proceed} noValidate className="space-y-4">
      <fieldset className="space-y-2">
        <legend className="mb-1 text-[13px] font-semibold">What would you like to do?</legend>
        {ROUTE_OPTIONS.map((option) => (
          <RadioCard key={option.id} name="abha-route" value={option.id} checked={route === option.id} onChange={() => { setRoute(option.id); setProblem(null) }} title={option.title} detail={option.detail} />
        ))}
      </fieldset>

      {(route === 'create_aadhaar' || route === 'login_aadhaar') && (
        <div>
          <TextInput label="Aadhaar number" type="password" inputMode="numeric" autoComplete="off" maxLength={12} value={aadhaar} onChange={(event) => setAadhaar(event.target.value.trim())} hint="12 digits. Clinic OS sends it to ABDM encrypted and never stores it." />
          {aadhaar.length >= 4 && <p className="mt-1 font-mono text-xs text-on-surface-variant">{maskAadhaar(aadhaar)}</p>}
        </div>
      )}
      {route === 'login_abha_number' && (
        <>
          <TextInput label="ABHA number" inputMode="numeric" autoComplete="off" value={abhaNumber} onChange={(event) => setAbhaNumber(event.target.value)} placeholder="91-0000-0000-0000" />
          <fieldset className="space-y-2">
            <legend className="mb-1 text-xs font-medium">Send the OTP to</legend>
            {['abdm', 'aadhaar'].map((value) => <RadioCard key={value} name="abha-otp-system" value={value} checked={otpSystem === value} onChange={() => setOtpSystem(value)} title={METHOD_TEXT[value]} />)}
          </fieldset>
        </>
      )}
      {route === 'login_abha_address' && <TextInput label="ABHA address" autoComplete="off" value={abhaAddress} onChange={(event) => setAbhaAddress(event.target.value)} placeholder="name@abdm" />}
      {route === 'find_mobile' && <TextInput label="Mobile number" prefix="+91" inputMode="numeric" maxLength={10} value={mobile} onChange={(event) => setMobile(event.target.value.trim())} />}

      {problem && <p role="alert" className="text-xs font-medium text-danger">{problem}</p>}
      <ErrorLine error={error} />
      <div className="flex justify-end">
        <ActionButton variant="primary" type="submit" disabled={busy}>{busy ? 'Please wait…' : route === 'create_aadhaar' ? 'Continue to consent' : route === 'find_mobile' ? 'Search' : route === 'login_abha_address' ? 'Look up address' : 'Send OTP'}</ActionButton>
      </div>
    </form>
  )
}

// ─── OTP (one rule for every OTP screen: 60 seconds, two resends) ────────────

function useNow() {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return now
}

function OtpStep({ flow, prefill, patient, runner }) {
  const [otp, setOtp] = useState('')
  const [mobile, setMobile] = useState(digits(prefill?.mobile ?? patient?.mobile ?? '').slice(-10))
  const [problem, setProblem] = useState(null)
  const now = useNow()
  const { busy, error, run } = runner
  const askMobile = flow.kind === 'create_aadhaar' && flow.step === 'otp_sent'
  const wait = flow.otp?.resendAvailableAt ? Math.max(0, Math.ceil((new Date(flow.otp.resendAvailableAt).getTime() - now) / 1000)) : 0
  const sentTo = flow.message && /ending/i.test(flow.message) ? flow.message : flow.maskedMobile ? `OTP sent to mobile number ending with ${flow.maskedMobile}` : flow.message

  const verify = (event) => {
    event.preventDefault()
    setProblem(null)
    if (!isOtp(otp)) return setProblem('Enter the 6-digit OTP.')
    if (askMobile && !isMobile(mobile)) return setProblem(MOBILE_INVALID)
    return run(async () => {
      const next = await abhaApi.verify(flow.id, askMobile ? { otp, mobile } : { otp })
      setOtp('')
      return next
    })
  }
  const resend = () => {
    setProblem(null)
    // The third attempt calls nothing and shows the message the test cases quote.
    if (flow.otp && flow.otp.resendsLeft <= 0) return setProblem(RESEND_LIMIT_MESSAGE)
    return run(() => abhaApi.resend(flow.id))
  }

  return (
    <form onSubmit={verify} noValidate className="space-y-4">
      {sentTo && <Banner tone="brand">{sentTo}</Banner>}
      {flow.step === 'mobile_otp_sent' && <p className="text-xs text-on-surface-variant">The communication mobile ending {flow.enrolMobileLast4} is not the Aadhaar-linked one, so it is verified with its own OTP.</p>}
      {flow.step === 'update_otp_sent' && <p className="text-xs text-on-surface-variant">Enter the OTP sent to the new mobile ending {flow.mobileUpdate?.last4} to update the ABHA.</p>}
      <TextInput label="OTP" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={otp} onChange={(event) => setOtp(event.target.value.trim())} />
      {askMobile && <TextInput label="Mobile number for ABHA communication" prefix="+91" inputMode="numeric" maxLength={10} value={mobile} onChange={(event) => setMobile(event.target.value.trim())} hint="If this is not the Aadhaar-linked mobile, it gets its own OTP next." />}
      {problem && <p role="alert" className="text-xs font-medium text-danger">{problem}</p>}
      <ErrorLine error={error} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-on-surface-variant">
          <ActionButton size="sm" onClick={resend} disabled={busy || wait > 0}>{wait > 0 ? `Resend OTP in ${wait}s` : 'Resend OTP'}</ActionButton>
          {flow.otp && <span className="ml-2">{flow.otp.resendsLeft} resend{flow.otp.resendsLeft === 1 ? '' : 's'} left</span>}
        </div>
        <ActionButton variant="primary" type="submit" disabled={busy}>{busy ? 'Verifying…' : 'Verify OTP'}</ActionButton>
      </div>
    </form>
  )
}

// ─── Choices before an OTP ───────────────────────────────────────────────────

function ChooseStep({ flow, runner }) {
  const [picked, setPicked] = useState(null)
  const { busy, error, run } = runner
  if (flow.step === 'choose_method') {
    return (
      <div className="space-y-3">
        <p className="text-xs text-on-surface-variant">{`This ABHA address offers ${flow.methods.length === 1 ? 'one way' : 'these ways'} to sign in.`}</p>
        {flow.methods.map((method) => (
          <ActionButton key={method} className="w-full" disabled={busy} onClick={() => run(() => abhaApi.requestOtp(flow.id, { otpSystem: method }))}>{METHOD_TEXT[method]}</ActionButton>
        ))}
        <ErrorLine error={error} />
      </div>
    )
  }
  // Find by mobile lists ABHAs by index and sends the OTP to the one chosen; a verification with several accounts asks
  // which one to continue with.
  const byIndex = flow.kind === 'find_mobile'
  const keyOf = (account) => (byIndex ? account.index : account.abhaNumber)
  return (
    <div className="space-y-3">
      <p className="text-xs text-on-surface-variant">{byIndex ? 'These ABHAs are on this mobile number. Ask the patient which one is theirs; the OTP goes only to that one.' : 'More than one ABHA answered. Choose the patient’s own.'}</p>
      <fieldset className="space-y-2">
        <legend className="sr-only">ABHA accounts</legend>
        {flow.accounts.map((account) => (
          <RadioCard
            key={keyOf(account)}
            name="abha-account"
            value={String(keyOf(account))}
            checked={picked === keyOf(account)}
            onChange={() => setPicked(keyOf(account))}
            title={account.name ?? 'Name not shown'}
            detail={[account.abhaNumber, account.abhaAddress, account.gender && GENDER_TEXT[account.gender]].filter(Boolean).join(' · ')}
          />
        ))}
      </fieldset>
      <ErrorLine error={error} />
      <div className="flex justify-end">
        <ActionButton variant="primary" disabled={picked === null || busy} onClick={() => run(() => (byIndex ? abhaApi.requestOtp(flow.id, { index: picked }) : abhaApi.chooseAccount(flow.id, picked)))}>
          {byIndex ? 'Send OTP' : 'Continue'}
        </ActionButton>
      </div>
    </div>
  )
}

// ─── Creation: the ABHA address ──────────────────────────────────────────────

function AddressStep({ flow, runner }) {
  const list = useApiResource(() => abhaApi.suggestions(flow.id), `abha-suggestions-${flow.id}`)
  const [chosen, setChosen] = useState('')
  const [own, setOwn] = useState('')
  const { busy, error, run } = runner
  const rules = abhaAddressRules(own)
  const existing = flow.profile?.abhaAddress
  const value = own || chosen

  return (
    <div className="space-y-4">
      <Banner tone="brand" title={flow.isNew === false ? 'This Aadhaar already has an ABHA' : 'ABHA number created'}>
        ABHA number <strong className="font-mono">{flow.profile?.abhaNumber}</strong>. {existing ? `It already has the address ${existing}; you can keep it or add another.` : 'Now choose an ABHA address.'}
      </Banner>
      {!list.data ? <p className="text-xs text-on-surface-variant">{list.error ? list.error.message : 'Loading suggestions…'}</p> : (
        <fieldset className="space-y-2">
          <legend className="mb-1 text-[13px] font-semibold">Suggested addresses</legend>
          {list.data.suggestions.length ? list.data.suggestions.map((suggestion) => (
            <RadioCard key={suggestion} name="abha-suggestion" value={suggestion} checked={!own && chosen === suggestion} onChange={() => { setChosen(suggestion); setOwn('') }} title={suggestion} />
          )) : <p className="text-xs text-on-surface-variant">ABDM offered no suggestions. Enter one below.</p>}
        </fieldset>
      )}
      <div>
        <TextInput label="Or the patient’s own address" autoComplete="off" value={own} onChange={(event) => setOwn(event.target.value.trim())} hint="ABDM adds the @abdm (or @sbx) ending." />
        <ul className="mt-2 space-y-1" aria-label="ABHA address rules">
          {rules.map((rule) => (
            <li key={rule.id} className={cn('flex items-center gap-1.5 text-xs', own ? (rule.ok ? 'text-emerald-700' : 'text-danger') : 'text-outline')}>
              {own && rule.ok ? <CheckCircle2 className="size-3.5" aria-hidden="true" /> : <Circle className="size-3.5" aria-hidden="true" />}
              {rule.label}
            </li>
          ))}
        </ul>
      </div>
      <ErrorLine error={error} />
      <div className="flex flex-wrap justify-end gap-2">
        {existing && <ActionButton disabled={busy} onClick={() => run(() => abhaApi.setAddress(flow.id, null))}>Continue with {existing}</ActionButton>}
        <ActionButton variant="primary" disabled={!value || (own && !rules.every((rule) => rule.ok)) || busy} onClick={() => run(() => abhaApi.setAddress(flow.id, value))}>{busy ? 'Saving…' : 'Create address'}</ActionButton>
      </div>
    </div>
  )
}

// ─── Verified ────────────────────────────────────────────────────────────────

function Compare({ profile, record, recordLabel }) {
  const rows = [
    ['Name', profile.name, record.fullName],
    ['Gender', GENDER_TEXT[profile.gender], GENDER_TEXT[record.gender] ?? record.gender],
    ['Date of birth', profile.dateOfBirth ? fmtDate(profile.dateOfBirth) : profile.yearOfBirth ? `Year ${profile.yearOfBirth}` : '—', fmtDate(record.dateOfBirth)],
    ['Mobile', profile.mobile, record.mobile],
  ]
  return (
    <table className="w-full text-left text-xs">
      <thead className="text-[10px] tracking-wide text-outline uppercase">
        <tr><th className="py-1.5 font-semibold" /><th className="py-1.5 font-semibold">ABHA</th><th className="py-1.5 font-semibold">{recordLabel}</th></tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {rows.map(([label, left, right]) => (
          <tr key={label} className={cn(left && right && String(left).toLowerCase() !== String(right).toLowerCase() && 'bg-amber-50')}>
            <th scope="row" className="py-1.5 pr-2 font-medium text-on-surface-variant">{label}</th>
            <td className="py-1.5 pr-2">{left || '—'}</td>
            <td className="py-1.5">{right || '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function Profile({ flow }) {
  const profile = flow.profile
  const fields = [
    ['ABHA number', profile.abhaNumber ?? 'None (ABHA address only)'],
    ['ABHA address', profile.abhaAddress ?? '—'],
    ['Name', profile.name ?? '—'],
    ['Gender', GENDER_TEXT[profile.gender] ?? '—'],
    ['Date of birth', profile.dateOfBirth ? fmtDate(profile.dateOfBirth) : profile.yearOfBirth ? `Year ${profile.yearOfBirth} (day and month not given)` : '—'],
    ['Mobile', profile.mobile ? `+91 ${profile.mobile}` : '—'],
    ['Address', [profile.addressLine, profile.district, profile.state, profile.pinCode].filter(Boolean).join(', ') || '—'],
  ]
  return (
    <div className="flex gap-4 rounded-md border border-slate-200 bg-surface-lowest p-4">
      {profile.photo && <img src={`data:image/jpeg;base64,${profile.photo}`} alt="" className="size-20 shrink-0 rounded object-cover" />}
      <dl className="grid flex-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
        {fields.map(([label, value]) => (
          <div key={label}><dt className="text-[10px] font-semibold tracking-wide text-outline uppercase">{label}</dt><dd className="font-medium break-words">{value}</dd></div>
        ))}
        <div><dt className="text-[10px] font-semibold tracking-wide text-outline uppercase">KYC</dt><dd>{profile.kycVerified ? <StatusPill tone="success">KYC verified</StatusPill> : profile.kycVerified === false ? <StatusPill tone="warning">Not KYC verified</StatusPill> : '—'}</dd></div>
      </dl>
    </div>
  )
}

function MobileOffer({ flow, recordMobile, runner }) {
  const [declined, setDeclined] = useState(false)
  const { busy, run } = runner
  if (flow.mobileUpdate?.verified) return <Banner tone="brand">The ABHA’s mobile is now the one ending {flow.mobileUpdate.last4}.</Banner>
  if (!recordMobile || !flow.profile.mobile || recordMobile === flow.profile.mobile || declined) return null
  if (flow.kind === 'login_abha_address') {
    return <Banner tone="neutral">The ABHA’s mobile differs from this record’s. ABDM offers no way to update it from an ABHA address sign-in; the patient can change it in their ABHA app.</Banner>
  }
  return (
    <Banner
      tone="warning"
      title="The mobile on the ABHA differs from this record’s"
      action={
        <div className="flex gap-2">
          <ActionButton size="sm" onClick={() => setDeclined(true)}>No</ActionButton>
          <ActionButton size="sm" variant="primary" disabled={busy} onClick={() => run(() => abhaApi.updateMobile(flow.id, recordMobile))}>Yes, update</ActionButton>
        </div>
      }
    >
      Update the ABHA’s mobile to +91 {recordMobile}? An OTP goes to that number.
    </Banner>
  )
}

function VerifiedStep({ flow, patient, prefill, runner, onUse, onLinked }) {
  const { can } = useAuth()
  const { busy, error, run } = runner
  const profile = flow.profile
  const noCard = flow.kind === 'login_abha_address' && !profile.abhaNumber
  const elsewhere = flow.linkedTo && flow.linkedTo.id !== patient?.id ? flow.linkedTo : null
  const recordMobile = digits(patient?.mobile ?? prefill?.mobile ?? '').slice(-10) || null

  const link = (patientId) => run(async () => {
    await abhaApi.link(flow.id, patientId)
    onLinked?.(patientId)
    return null
  })

  return (
    <div className="space-y-4">
      <Profile flow={flow} />
      <p className="text-xs">
        {noCard ? (
          <span className="text-on-surface-variant">This ABHA address has no KYC-verified ABHA number, so ABDM issues no ABHA card for it.</span>
        ) : (
          <a href={abhaApi.cardUrl(flow.id)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-semibold text-brand hover:underline">View or download the ABHA card <ExternalLink className="size-3" aria-hidden="true" /></a>
        )}
      </p>
      <MobileOffer flow={flow} recordMobile={recordMobile} runner={runner} />

      {elsewhere ? (
        // One ABHA, one record: an ABHA already linked here opens a comparison, never a second registration.
        <div className="space-y-3">
          <Banner tone="warning" title={ALREADY_LINKED}>{elsewhere.fullName} · {elsewhere.mrn}</Banner>
          <Compare profile={profile} record={elsewhere} recordLabel={`Record ${elsewhere.mrn}`} />
          <ActionButton variant="primary" to={pathFor(ROUTES.patientHub, { patientId: elsewhere.id })}>Open {elsewhere.mrn}</ActionButton>
        </div>
      ) : !profile.abhaNumber ? (
        <Banner tone="neutral">An ABHA address without an ABHA number cannot be linked to a patient record.</Banner>
      ) : patient ? (
        <div className="space-y-3">
          <Compare profile={profile} record={patient} recordLabel="This record" />
          {can('patients.edit') ? (
            <ActionButton variant="primary" disabled={busy} onClick={() => link(patient.id)}>{flow.linkedTo ? 'Update the link' : 'Link to this record'}</ActionButton>
          ) : (
            <p className="text-xs text-on-surface-variant">Linking needs permission to edit patients.</p>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {flow.matches.length > 0 && (
            <div className="space-y-2">
              <p className="text-[13px] font-semibold">Records with the same mobile</p>
              {flow.matches.map((match) => (
                <div key={match.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 p-3 text-xs">
                  <span><strong>{match.fullName}</strong> · {match.mrn} · {GENDER_TEXT[match.gender]} · {fmtDate(match.dateOfBirth)}</span>
                  {can('patients.edit') && <ActionButton size="sm" disabled={busy} onClick={() => link(match.id)}>Link ABHA to this record</ActionButton>}
                </div>
              ))}
            </div>
          )}
          {onUse && <ActionButton variant="primary" onClick={() => onUse(flow)}>Use for a new registration</ActionButton>}
        </div>
      )}
      <ErrorLine error={error} />
    </div>
  )
}

// ─── The journey ─────────────────────────────────────────────────────────────

const ENDED = { completed: 'This ABHA is now linked.', replaced: 'This journey continued as an ABHA creation.', failed: 'ABDM did not complete this request.' }

// Creating or verifying an ABHA at the desk. From a patient record (`patient`) it ends in linking; from registration
// (`prefill` with the name and mobile typed so far) it hands the verified ABHA back through `onUse`.
export default function AbhaJourney({ patient, prefill, onClose, onUse, onLinked }) {
  const [flow, setFlow] = useState(null)
  const runner = useRunner(setFlow)
  const [startRoute, setStartRoute] = useState('create_aadhaar')
  const restart = (route = startRoute) => {
    runner.setError(null)
    setStartRoute(route)
    setFlow(null)
  }
  const closed = runner.error && ['ABHA_FLOW_CLOSED', 'ABHA_FLOW_EXPIRED', 'ABHA_FLOW_CHANGED'].includes(runner.error.code)

  let body
  if (!flow) {
    body = <StartStep key={startRoute} initialRoute={startRoute} patient={patient} prefill={prefill} runner={runner} />
  } else if (['otp_sent', 'mobile_otp_sent', 'update_otp_sent'].includes(flow.step)) {
    body = <OtpStep key={`${flow.id}-${flow.step}`} flow={flow} patient={patient} prefill={prefill} runner={runner} />
  } else if (flow.step === 'choose_method' || flow.step === 'choose_account') {
    body = <ChooseStep key={`${flow.id}-${flow.step}`} flow={flow} runner={runner} />
  } else if (flow.step === 'address') {
    body = <AddressStep flow={flow} runner={runner} />
  } else if (flow.step === 'verified') {
    body = <VerifiedStep flow={flow} patient={patient} prefill={prefill} runner={runner} onUse={onUse} onLinked={onLinked} />
  } else if (flow.step === 'not_found') {
    body = (
      <div className="space-y-3">
        <Banner tone="warning">{flow.message}</Banner>
        <ActionButton variant="primary" onClick={() => restart('create_aadhaar')}>Create an ABHA instead</ActionButton>
      </div>
    )
  } else if (flow.step === 'no_abha') {
    // Creation carries on from what this journey holds; the Aadhaar number is not asked again.
    body = (
      <div className="space-y-3">
        <Banner tone="warning">{flow.message}</Banner>
        <ConsentStep
          beneficiary={(patient?.fullName ?? prefill?.beneficiaryName ?? '').trim()}
          busy={runner.busy}
          onBack={() => restart('login_aadhaar')}
          actionLabel="Agree and create ABHA"
          onAgree={(consent) => runner.run(() => abhaApi.createFromLogin(flow.id, consent))}
        />
        <ErrorLine error={runner.error} />
      </div>
    )
  } else if (flow.step === 'no_method') {
    body = <Banner tone="warning">This ABHA address offers no OTP sign-in. The patient can verify with their ABHA number or Aadhaar instead.</Banner>
  } else {
    body = <Banner tone={flow.step === 'completed' ? 'brand' : 'neutral'}>{ENDED[flow.step] ?? 'This journey has ended.'}</Banner>
  }

  return (
    <Drawer
      open
      onClose={onClose}
      width="max-w-2xl"
      eyebrow="ABDM · ABHA"
      title={patient ? `ABHA for ${patient.fullName}` : 'Create or verify ABHA'}
      description="Ayushman Bharat Health Account. Use the patient’s own details only; every step is recorded."
      footer={
        <div className="flex justify-between gap-2">
          {flow ? <ActionButton onClick={() => restart()}>Start again</ActionButton> : <span />}
          <ActionButton onClick={onClose}>Close</ActionButton>
        </div>
      }
    >
      <div className="space-y-4 p-5">
        {closed && <Banner tone="warning" action={<ActionButton size="sm" onClick={() => restart()}>Start again</ActionButton>}>{runner.error.message}</Banner>}
        {body}
      </div>
    </Drawer>
  )
}
