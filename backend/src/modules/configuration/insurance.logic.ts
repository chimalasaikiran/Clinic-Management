// The figures of the insurance overview, worked out from the clinic's own partners and agreements.

export interface PartnerFacts {
  id: string
  type: 'insurer' | 'tpa'
  active: boolean
}

export interface AgreementSummaryFacts {
  status: 'draft' | 'active' | 'expired' | 'ended'
  coverage: string[]
  branches: Array<{ id: string }>
}

export interface MemberCount {
  partnerId: string | null
  registered: number
  active: number
}

// Coverage counts only what an active agreement covers today; drafts, expired and ended ones cover nothing.
export function insuranceTotals(partners: PartnerFacts[], agreements: AgreementSummaryFacts[]) {
  const active = agreements.filter((agreement) => agreement.status === 'active')
  const having = (status: AgreementSummaryFacts['status']) => agreements.filter((agreement) => agreement.status === status).length
  return {
    insurers: partners.filter((partner) => partner.active && partner.type === 'insurer').length,
    tpas: partners.filter((partner) => partner.active && partner.type === 'tpa').length,
    coveredBranches: new Set(active.flatMap((agreement) => agreement.branches.map((branch) => branch.id))).size,
    coveredServices: new Set(active.flatMap((agreement) => agreement.coverage)).size,
    activeAgreements: active.length,
    draftAgreements: having('draft'),
    expiredAgreements: having('expired'),
    endedAgreements: having('ended'),
  }
}

// Name matching for partners: "Star Health" and "star health " are one partner.
export const partnerKey = (type: string, name: string) => `${type}:${name.trim().toLowerCase()}`
