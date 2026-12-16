import { BILLING_METHODS, COVERAGE_SERVICES } from './data/options'

// Turns the overview response (GET /v1/insurance/overview) into what the dashboard and Insurance Management show.

const STATUS_ORDER = ['active', 'draft', 'expired', 'ended']
const NONE = { registered: 0, active: 0 }

const labelsOf = (options, ids) => options.filter((option) => ids.includes(option.id)).map((option) => option.label).join(', ') || '—'
export const methodNames = (ids) => labelsOf(BILLING_METHODS, ids)
export const serviceNames = (ids) => labelsOf(COVERAGE_SERVICES, ids)

export function insuranceTiles({ acceptsInsurance, totals, members }) {
  return [
    { label: 'Insurance status', value: acceptsInsurance ? 'Enabled' : 'Disabled', hint: acceptsInsurance === null ? 'Not configured yet' : undefined },
    { label: 'Insurance providers', value: totals.insurers, hint: 'Insurance companies' },
    { label: 'TPAs', value: totals.tpas },
    { label: 'Covered branches', value: totals.coveredBranches, hint: 'Under active agreements' },
    { label: 'Covered services', value: totals.coveredServices, hint: 'Under active agreements' },
    { label: 'Active agreements', value: totals.activeAgreements, hint: totals.draftAgreements ? `${totals.draftAgreements} ${totals.draftAgreements === 1 ? 'draft' : 'drafts'} to activate` : undefined },
    { label: 'Expired agreements', value: totals.expiredAgreements },
    { label: 'Insurance members', value: members.registered, hint: `${members.active} active (verified and in date)` },
  ]
}

const membersOf = (overview, id) => overview.members.byPartner.find((entry) => entry.partnerId === id) ?? NONE
const inUse = (overview, partner, agreements) => partner.active || agreements.length > 0 || membersOf(overview, partner.id).registered > 0

// One row per insurer with the agreement that matters most: the active one, else a draft, else the latest past one.
export function providerRows(overview) {
  return overview.partners.filter((partner) => partner.type === 'insurer').flatMap((partner) => {
    const agreements = overview.agreements.filter((agreement) => agreement.insurer.id === partner.id)
    if (!inUse(overview, partner, agreements)) return []
    const agreement = STATUS_ORDER.map((status) => agreements.find((entry) => entry.status === status)).find(Boolean) ?? null
    return [{ ...partner, agreement, others: Math.max(0, agreements.length - 1), members: membersOf(overview, partner.id) }]
  })
}

export function tpaRows(overview) {
  return overview.partners.filter((partner) => partner.type === 'tpa').flatMap((partner) => {
    const agreements = overview.agreements.filter((agreement) => agreement.tpa?.id === partner.id)
    if (!inUse(overview, partner, agreements)) return []
    const active = agreements.filter((agreement) => agreement.status === 'active')
    return [{ ...partner, insurers: [...new Set(active.map((agreement) => agreement.insurer.name))], members: membersOf(overview, partner.id) }]
  })
}

// Which insurers each branch and each service is covered by today.
export function coverageRows(overview) {
  const active = overview.agreements.filter((agreement) => agreement.status === 'active')
  const insurers = (covers) => [...new Set(active.filter(covers).map((agreement) => agreement.insurer.name))]
  return {
    branches: overview.branches.map((branch) => ({ id: branch.id, name: branch.name, insurers: insurers((agreement) => agreement.branches.some((entry) => entry.id === branch.id)) })),
    services: COVERAGE_SERVICES.map((service) => ({ id: service.id, name: service.label, insurers: insurers((agreement) => agreement.coverage.includes(service.id)) })),
  }
}
