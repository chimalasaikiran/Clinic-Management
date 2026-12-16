import { isBlank } from '../../lib/validators'
import { PARTNERS } from './data/options'
import { agreementFileError } from './validation'

// The state behind the insurance form used while registering a clinic and, later, from Insurance Management.

// One key per partner, the same whether it comes from the built-in list or the clinic's saved partners.
export const keyOf = (type, name) => `${type}:${name.trim().toLowerCase()}`

export const EMPTY_TERMS = { later: false, tpaKey: '', reference: '', startDate: '', endDate: '', file: null, document: null }

// Every partner that can be ticked: the built-in list, the clinic's saved ones and any just typed in.
export function partnerChoices(saved, typed = []) {
  const listed = PARTNERS.map((partner) => ({ name: partner.name, type: partner.type === 'TPA' ? 'tpa' : 'insurer', listed: true }))
  const kept = (saved?.partners ?? []).map(({ name, type, listed: fromList }) => ({ name, type, listed: fromList }))
  return [...new Map([...listed, ...kept, ...typed].map((partner) => [keyOf(partner.type, partner.name), { ...partner, key: keyOf(partner.type, partner.name) }])).values()]
}

// Insurers and TPAs on an active agreement stay selected: the agreement has to be ended first.
export function lockedKeys(saved) {
  const active = saved.agreements.filter((agreement) => agreement.status === 'active')
  return new Set(active.flatMap((agreement) => [keyOf('insurer', agreement.insurer.name), ...(agreement.tpa ? [keyOf('tpa', agreement.tpa.name)] : [])]))
}

// What was saved before, as the form's starting point. A clinic with one branch has it chosen already.
export function draftFrom(saved, branches) {
  const drafts = saved.agreements.filter((agreement) => agreement.status === 'draft')
  const locked = lockedKeys(saved)
  const [first] = drafts
  const keys = saved.partners.filter((partner) => partner.active).map((partner) => keyOf(partner.type, partner.name))
  const terms = {}
  for (const key of keys.filter((entry) => entry.startsWith('insurer:'))) {
    const agreement = drafts.find((entry) => keyOf('insurer', entry.insurer.name) === key)
    terms[key] = agreement
      ? { ...EMPTY_TERMS, tpaKey: agreement.tpa ? keyOf('tpa', agreement.tpa.name) : '', reference: agreement.reference, startDate: agreement.startDate, endDate: agreement.endDate, document: agreement.document }
      : { ...EMPTY_TERMS, later: true }
  }
  return {
    accepts: saved.acceptsInsurance === null ? '' : saved.acceptsInsurance ? 'yes' : 'no',
    keys: [...new Set([...keys, ...locked])],
    terms,
    methods: first?.methods ?? [],
    branchIds: first?.branches.map((branch) => branch.id) ?? (branches.length === 1 ? [branches[0].id] : []),
    services: first?.coverage ?? [],
  }
}

export const insurerKeys = (draft) => draft.keys.filter((key) => key.startsWith('insurer:'))
export const tpaKeys = (draft) => draft.keys.filter((key) => key.startsWith('tpa:'))
export const termsOf = (draft, key) => draft.terms[key] ?? EMPTY_TERMS
export const withAgreement = (draft) => insurerKeys(draft).filter((key) => !termsOf(draft, key).later)

export function togglePartner(draft, key) {
  const keys = draft.keys.includes(key) ? draft.keys.filter((entry) => entry !== key) : [...draft.keys, key]
  // Terms that went through a TPA just removed fall back to the insurer.
  const terms = Object.fromEntries(Object.entries(draft.terms).map(([insurer, entry]) => [insurer, keys.includes(entry.tpaKey) ? entry : { ...entry, tpaKey: '' }]))
  return { ...draft, keys, terms }
}

export function validateSetup(draft) {
  const errors = {}
  if (!draft.accepts) errors.accepts = 'Choose whether your clinic accepts insurance.'
  if (draft.accepts !== 'yes') return errors
  if (!insurerKeys(draft).length) errors.insurers = 'Select at least one insurance company.'
  const agreements = withAgreement(draft)
  const seen = new Set()
  for (const key of agreements) {
    const { reference, startDate, endDate, file } = termsOf(draft, key)
    const found = {}
    const sameReference = reference.trim().toLowerCase()
    if (isBlank(reference) || sameReference.length < 3) found.reference = 'Enter the agreement reference.'
    else if (seen.has(sameReference)) found.reference = 'Another agreement here has this reference.'
    if (isBlank(startDate)) found.startDate = 'Pick the start date.'
    if (isBlank(endDate)) found.endDate = 'Pick the expiry date.'
    else if (startDate && endDate <= startDate) found.endDate = 'The expiry date must be after the start date.'
    const fileProblem = agreementFileError(file)
    if (fileProblem) found.file = fileProblem
    seen.add(sameReference)
    if (Object.keys(found).length) errors.terms = { ...errors.terms, [key]: found }
  }
  if (agreements.length) {
    if (!draft.methods.length) errors.methods = 'Choose cashless, reimbursement or both.'
    if (!draft.branchIds.length) errors.branches = 'Choose at least one branch.'
    if (!draft.services.length) errors.services = 'Choose at least one service.'
  }
  return errors
}

// The request body. `documentIds` holds the uploaded PDF of each insurer that has one.
export function setupRequest(draft, partners, documentIds = {}) {
  if (draft.accepts !== 'yes') return { accepts: false }
  const byKey = new Map(partners.map((partner) => [partner.key, partner]))
  const chosen = (keys) => keys.map((key) => byKey.get(key)).map(({ name, listed }) => ({ name, listed }))
  const agreements = withAgreement(draft).map((key) => {
    const { tpaKey, reference, startDate, endDate, document } = termsOf(draft, key)
    return { insurer: byKey.get(key).name, tpa: tpaKey ? byKey.get(tpaKey).name : null, reference: reference.trim(), startDate, endDate, documentId: documentIds[key] ?? document?.id ?? null }
  })
  return { accepts: true, insurers: chosen(insurerKeys(draft)), tpas: chosen(tpaKeys(draft)), agreements, branchIds: draft.branchIds, methods: draft.methods, coverage: draft.services }
}
