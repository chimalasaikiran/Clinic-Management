import { useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import ActionButton from '../../../components/workspace/ActionButton'
import { RadioCard, SearchBox } from '../../../components/workspace/controls'
import { Cell, Row, Table } from '../../../components/workspace/DataTable'
import DetailList from '../../../components/workspace/DetailList'
import { SelectInput, TextInput } from '../../../components/workspace/FormControls'
import Panel from '../../../components/workspace/Panel'
import { Banner, Steps, TextLink } from '../../../components/workspace/RecordKit'
import { pathFor, ROUTES } from '../../../config/routes'
import { useApiResource } from '../../../hooks/useApiResource'
import LoadingState from '../../patients/components/LoadingState'
import { formatDate } from '../../patients/format'
import { insuranceApi } from '../api'
import { claimChoice, claimRequest, METHODS, rupees, validateClaim } from '../claimLogic'
import { startingValues, withAgreement, withMethod, withPolicy } from '../claimValues'
import InsuranceFrame from '../components/InsuranceFrame'
import TextArea from '../components/TextArea'

const STEPS = ['Choose the invoice', 'Claim details', 'Review and save']
const unusable = (entry) => (entry.issues.length ? ` — ${entry.issues[0]}` : '')

// Creates a draft claim from an invoice (?invoice=<id>, or chosen here), or edits a saved draft.
export default function ClaimFormPage() {
  const { claimId } = useParams()
  const [params] = useSearchParams()
  return claimId ? <EditDraft key={claimId} claimId={claimId} /> : <NewClaim key={params.get('invoice') ?? 'choose'} invoiceId={params.get('invoice')} patientId={params.get('patient') ?? ''} />
}

function Frame({ title, step, children }) {
  return (
    <InsuranceFrame crumbs={[{ label: 'Insurance Claims', to: ROUTES.insuranceClaims }, { label: title }]} title={title} description="The claim is saved as a draft. Nothing is sent to the insurer or TPA from here, and the invoice is not changed.">
      <Steps steps={STEPS} current={step} />
      {children}
    </InsuranceFrame>
  )
}

function NewClaim({ invoiceId, patientId }) {
  if (!invoiceId) return <Frame title="New Claim" step={0}><InvoicePicker patientId={patientId} /></Frame>
  return <ClaimEditor title="New Claim" invoiceId={invoiceId} save={(body) => insuranceApi.createClaim({ invoiceId, ...body })} />
}

function EditDraft({ claimId }) {
  const claim = useApiResource(() => insuranceApi.claim(claimId), claimId)
  const back = <TextLink to={pathFor(ROUTES.insuranceClaim, { claimId })}>Open the claim</TextLink>
  if (!claim.data) return <Frame title="Edit Claim" step={1}><LoadingState label="Loading the claim…" error={claim.error} onRetry={claim.reload} /></Frame>
  if (claim.data.status !== 'draft') return <Frame title="Edit Claim" step={1}><Banner tone="warning" title="Only a draft claim can be edited" action={back}>This claim has already been submitted.</Banner></Frame>
  return <ClaimEditor title={`Edit ${claim.data.reference}`} invoiceId={claim.data.invoice.id} claim={claim.data} save={(body) => insuranceApi.updateClaim(claimId, { ...body, version: claim.data.version })} />
}

function InvoicePicker({ patientId }) {
  const [query, setQuery] = useState('')
  const search = { query: query.trim(), patientId }
  const invoices = useApiResource(() => insuranceApi.claimInvoices(search), JSON.stringify(search))
  const rows = invoices.data ?? []
  return (
    <Panel title="Invoices that can be claimed" subtitle="Issued invoices without an open claim. The 20 newest matches are shown." bodyClassName="p-0!">
      <div className="border-b border-slate-100 p-5"><SearchBox value={query} onChange={setQuery} label="Search invoices" placeholder="Search invoice number, patient name or patient ID" /></div>
      {!invoices.data || invoices.error ? <div className="p-5"><LoadingState label="Loading invoices…" error={invoices.error} onRetry={invoices.reload} /></div> : (
        <Table headings={['Invoice', 'Patient', 'Branch', 'Total', 'Unpaid', 'Policies', 'Action']} empty={rows.length === 0 && 'No invoices to claim from.'}>
          {rows.map((invoice) => (
            <Row key={invoice.id}>
              <Cell><span className="font-semibold">{invoice.reference}</span><br /><span className="text-xs text-outline">{formatDate(invoice.date)}</span></Cell>
              <Cell>{invoice.patient.fullName}<br /><span className="text-xs text-outline">{invoice.patient.mrn}</span></Cell>
              <Cell>{invoice.branch.name}</Cell>
              <Cell>{rupees(invoice.total)}</Cell>
              <Cell>{rupees(invoice.balance)}</Cell>
              <Cell>{invoice.policies || <Link to={pathFor(ROUTES.patientInsurance, { patientId: invoice.patient.id })} className="font-semibold text-brand hover:underline">Add a policy</Link>}</Cell>
              <Cell><ActionButton size="sm" to={`${ROUTES.insuranceClaimNew}?invoice=${invoice.id}`} aria-label={`Claim ${invoice.reference}`}>Claim</ActionButton></Cell>
            </Row>
          ))}
        </Table>
      )}
    </Panel>
  )
}

function ClaimEditor({ title, invoiceId, claim, save }) {
  const options = useApiResource(() => insuranceApi.claimOptions(invoiceId), invoiceId)
  if (!options.data) return <Frame title={title} step={1}><LoadingState label="Loading the invoice…" error={options.error} onRetry={options.reload} /></Frame>

  const { openClaim, policies, invoice } = options.data
  if (openClaim && openClaim.id !== claim?.id) {
    return (
      <Frame title={title} step={1}>
        <Banner tone="warning" title={`${invoice.reference} already has a claim`} action={<TextLink to={pathFor(ROUTES.insuranceClaim, { claimId: openClaim.id })}>Open {openClaim.reference}</TextLink>}>An invoice has one claim at a time. It can be claimed again only if that claim is rejected or discarded.</Banner>
      </Frame>
    )
  }
  if (!policies.length) {
    return (
      <Frame title={title} step={1}>
        <Banner tone="warning" title={`${invoice.patient.fullName} has no insurance policy`} action={<TextLink to={pathFor(ROUTES.patientInsurance, { patientId: invoice.patient.id })}>Add a policy</TextLink>}>Add the patient’s policy first, then create the claim.</Banner>
      </Frame>
    )
  }
  return <ClaimForm title={title} options={options.data} claim={claim} save={save} />
}

function ClaimForm({ title, options, claim, save }) {
  const navigate = useNavigate()
  const [values, setValues] = useState(() => startingValues(options, claim))
  const [errors, setErrors] = useState({})
  const [reviewing, setReviewing] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const { invoice, policies, practitioners } = options
  const { policy, agreement, claimable } = claimChoice(options, values)
  const field = (key) => ({ value: values[key], error: errors[key], onChange: (event) => setValues((current) => ({ ...current, [key]: event.target.value })) })

  const review = (event) => {
    event.preventDefault()
    const found = validateClaim(values, options)
    setErrors(found)
    setFailure('')
    if (!Object.keys(found).length) setReviewing(true)
  }
  const confirm = async () => {
    setPending(true)
    setFailure('')
    try {
      const saved = await save(claimRequest(values))
      navigate(pathFor(ROUTES.insuranceClaim, { claimId: saved.id }), { state: { notice: `${saved.reference} is saved as a draft.` } })
    } catch (failed) {
      setErrors(failed.fieldErrors?.() ?? {})
      setFailure(failed.message)
      setReviewing(false)
      setPending(false)
    }
  }

  const invoicePanel = (
    <Panel title={`Invoice ${invoice.reference}`} subtitle={`${formatDate(invoice.date)} · ${invoice.branch.name}`} className="self-start">
      <DetailList
        columns={1}
        items={[
          { label: 'Patient', value: `${invoice.patient.fullName} · ${invoice.patient.mrn}` },
          { label: 'Invoice total', value: rupees(invoice.total) },
          { label: 'Unpaid balance', value: rupees(invoice.balance) },
        ]}
      />
      <ul className="mt-4 divide-y divide-slate-100 border-t border-slate-100 text-xs">
        {invoice.lines.map((line, index) => <li key={index} className="flex justify-between gap-3 py-2"><span>{line.name}<br /><span className="text-outline">{line.category}</span></span><span className="font-medium">{rupees(line.total)}</span></li>)}
      </ul>
    </Panel>
  )

  if (reviewing) {
    return (
      <Frame title={title} step={2}>
        <div className="grid gap-5 lg:grid-cols-[1.9fr_1fr]">
          <Panel title="Review the claim" className="self-start">
            <DetailList
              items={[
                { label: 'Insurer', value: policy.insurer.name },
                { label: 'TPA', value: agreement.tpa?.name ?? policy.tpa?.name ?? 'Direct with insurer' },
                { label: 'Policy', value: `${policy.policyNumber} · valid to ${formatDate(policy.expiryDate)}` },
                { label: 'Agreement', value: `${agreement.code} · ${agreement.reference}` },
                { label: 'Claim type', value: METHODS[values.method] },
                { label: 'Amount requested', value: `${rupees(Number(values.requestedAmount))} of ${rupees(invoice.total)}` },
                { label: 'Doctor / therapist', value: practitioners.find((entry) => entry.id === values.practitionerId)?.displayName ?? 'Not recorded' },
                { label: 'Treatment', value: values.treatment, full: true },
                ...(values.staffNotes.trim() ? [{ label: 'Staff notes', value: values.staffNotes, full: true }] : []),
              ]}
            />
            <div className="mt-6 flex justify-end gap-2 border-t border-slate-100 pt-4">
              <ActionButton disabled={pending} onClick={() => setReviewing(false)}>Back to details</ActionButton>
              <ActionButton variant="primary" disabled={pending} onClick={confirm}>{pending ? 'Saving…' : 'Save draft claim'}</ActionButton>
            </div>
          </Panel>
          {invoicePanel}
        </div>
      </Frame>
    )
  }

  return (
    <Frame title={title} step={1}>
      {failure && <Banner tone="danger" className="mb-5" title="The claim was not saved">{failure}</Banner>}
      <form onSubmit={review} noValidate className="grid gap-5 lg:grid-cols-[1.9fr_1fr]">
        <Panel title="Claim details" className="self-start">
          <div className="grid gap-4 sm:grid-cols-2">
            <SelectInput
              label="Insurance policy" required placeholder="Choose a policy" {...field('policyId')}
              options={policies.map((entry) => ({ value: entry.id, label: `${entry.insurer.name} · ${entry.policyNumber}${unusable(entry)}` }))}
              onChange={(event) => setValues((current) => withPolicy({ ...current, policyId: event.target.value }, options))}
            />
            <SelectInput
              label="Insurance agreement" required placeholder={policy && !policy.agreements.length ? 'No agreement with this insurer' : 'Choose an agreement'} disabled={!policy?.agreements.length} {...field('agreementId')}
              options={(policy?.agreements ?? []).map((entry) => ({ value: entry.id, label: `${entry.code} · ${entry.reference}${unusable(entry)}` }))}
              onChange={(event) => setValues((current) => withAgreement({ ...current, agreementId: event.target.value }, options))}
            />
            {policy && policy.verification !== 'verified' && <Banner tone="warning" className="sm:col-span-2" title="This policy is not verified yet">Check it with the insurer before the claim is submitted.</Banner>}
            {agreement && (
              <fieldset className="sm:col-span-2">
                <legend className="mb-1.5 text-[13px] font-semibold text-slate-800">Claim type <span className="text-rose-500">*</span></legend>
                <div className="grid gap-3 sm:grid-cols-2">
                  {agreement.methods.map((entry) => (
                    <RadioCard key={entry.method} name="method" value={entry.method} checked={values.method === entry.method} title={METHODS[entry.method]} detail={`Up to ${rupees(entry.claimable)} of this invoice`} onChange={() => setValues((current) => withMethod({ ...current, method: entry.method }, options))} />
                  ))}
                </div>
                {agreement.methods.length === 0 && <p className="text-xs text-danger">The policy and the agreement do not allow the same claim type.</p>}
                {errors.method && <p role="alert" className="mt-1.5 text-xs text-rose-600">{errors.method}</p>}
              </fieldset>
            )}
            <TextInput label="Amount requested (₹)" required inputMode="decimal" hint={claimable === null ? undefined : `At most ${rupees(claimable)}`} {...field('requestedAmount')} />
            <SelectInput label="Doctor / therapist" options={[{ value: '', label: 'Not recorded' }, ...practitioners.map((entry) => ({ value: entry.id, label: entry.displayName }))]} {...field('practitionerId')} />
            <div className="sm:col-span-2"><TextArea label="Treatment" required maxLength={1000} {...field('treatment')} /></div>
            <div className="sm:col-span-2"><TextArea label="Staff notes" hint="Only your team sees this" maxLength={2000} {...field('staffNotes')} /></div>
          </div>
          <div className="mt-6 flex justify-end gap-2 border-t border-slate-100 pt-4">
            <ActionButton to={claim ? pathFor(ROUTES.insuranceClaim, { claimId: claim.id }) : ROUTES.insuranceClaimNew}>{claim ? 'Cancel' : 'Choose another invoice'}</ActionButton>
            <ActionButton type="submit" variant="primary">Review claim</ActionButton>
          </div>
        </Panel>
        {invoicePanel}
      </form>
    </Frame>
  )
}
