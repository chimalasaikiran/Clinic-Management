import { claimChoice } from './claimLogic'

// The claim form's values. Choosing a policy, agreement or claim type fills in what follows from it when only
// one usable choice is left, and the most that can be claimed.

export function withMethod(values, options) {
  const { claimable } = claimChoice(options, values)
  return { ...values, requestedAmount: claimable ? String(claimable) : '' }
}

export function withAgreement(values, options) {
  const methods = claimChoice(options, values).agreement?.methods ?? []
  return withMethod({ ...values, method: methods.length === 1 ? methods[0].method : '' }, options)
}

export function withPolicy(values, options) {
  const usable = (claimChoice(options, values).policy?.agreements ?? []).filter((agreement) => !agreement.issues.length)
  return withAgreement({ ...values, agreementId: usable.length === 1 ? usable[0].id : '' }, options)
}

export function startingValues(options, claim) {
  if (claim) {
    return {
      policyId: claim.policyId, agreementId: claim.agreementId, method: claim.method, practitionerId: claim.practitionerId ?? '', treatment: claim.treatment, requestedAmount: String(claim.requestedAmount), staffNotes: claim.staffNotes,
    }
  }
  const usable = options.policies.filter((policy) => !policy.issues.length)
  const listed = options.practitioners.some((entry) => entry.id === options.practitionerId)
  const values = {
    policyId: usable.length === 1 ? usable[0].id : '', agreementId: '', method: '', practitionerId: listed ? options.practitionerId : '',
    treatment: options.invoice.lines.map((line) => line.name).join(', ').slice(0, 1000), requestedAmount: '', staffNotes: '',
  }
  return withPolicy(values, options)
}
