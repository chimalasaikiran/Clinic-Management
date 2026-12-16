import { describe, expect, it } from 'vitest'
import type { LiveEvent } from '../../src/common/realtime/live.service'
import { insuranceSetupSchema } from '../../src/modules/configuration/configuration.schemas'
import { insuranceTotals } from '../../src/modules/configuration/insurance.logic'
import { patientSees, staffSees, StaffViewer } from '../../src/modules/notifications/live.logic'

const BRANCH = '01930000-0000-7000-8000-000000000001'
const agreement = { insurer: 'Star Health', tpa: 'Medi Assist', reference: 'STAR-01', startDate: '2026-12-01', endDate: '2027-11-30' }
const body = { accepts: true, insurers: [{ name: 'Star Health', listed: true }], tpas: [{ name: 'Medi Assist', listed: true }], agreements: [agreement], branchIds: [BRANCH], methods: ['cashless'], coverage: ['opd'] }
const problems = (value: unknown) => insuranceSetupSchema.safeParse(value).error?.issues.map((issue) => issue.path.join('.')) ?? []

describe('insurance overview totals', () => {
  const partner = (id: string, type: 'insurer' | 'tpa', active = true) => ({ id, type, active })
  const terms = (status: 'draft' | 'active' | 'expired' | 'ended', branches: string[], coverage: string[]) => ({ status, coverage, branches: branches.map((id) => ({ id })) })

  it('counts partners in use, and coverage from active agreements only', () => {
    const totals = insuranceTotals(
      [partner('a', 'insurer'), partner('b', 'insurer'), partner('c', 'insurer', false), partner('t', 'tpa')],
      [terms('active', ['north', 'south'], ['opd']), terms('active', ['north'], ['opd', 'daycare']), terms('expired', ['east'], ['diagnostics']), terms('draft', ['west'], ['diagnostics']), terms('ended', ['west'], ['opd'])],
    )
    expect(totals).toEqual({ insurers: 2, tpas: 1, coveredBranches: 2, coveredServices: 2, activeAgreements: 2, draftAgreements: 1, expiredAgreements: 1, endedAgreements: 1 })
  })

  it('is all zeroes before anything is set up', () => {
    expect(Object.values(insuranceTotals([], [])).every((value) => value === 0)).toBe(true)
  })
})

describe('insurance registration answers', () => {
  it('needs nothing more when the clinic does not accept insurance', () => {
    expect(insuranceSetupSchema.parse({ accepts: false })).toEqual({ accepts: false })
    expect(problems({})).not.toEqual([])
  })

  it('needs an insurer, and the coverage once there is an agreement', () => {
    expect(problems(body)).toEqual([])
    expect(problems({ accepts: true, insurers: [] })).toContain('insurers')
    expect(problems({ accepts: true, insurers: body.insurers })).toEqual([])
    expect(problems({ ...body, branchIds: [], methods: [], coverage: [] }).sort()).toEqual(['branchIds', 'coverage', 'methods'])
  })

  it('refuses dates out of order and a reference used twice', () => {
    expect(problems({ ...body, agreements: [{ ...agreement, endDate: '2026-11-30' }] })).toEqual(['agreements.0.endDate'])
    expect(problems({ ...body, agreements: [agreement, { ...agreement, insurer: 'HDFC ERGO', reference: 'star-01' }] })).toEqual(['agreements'])
  })
})

describe('insurance live updates', () => {
  const event: LiveEvent = { topic: 'insurance', orgId: 'org', entityId: 'org' }
  const viewer = (permissions: string[], orgId = 'org'): StaffViewer => ({ orgId, membershipId: 'm', canViewBookings: true, permissions: new Set(permissions), scope: { appointments: 'all', patients: 'all', branches: 'all' } })

  it('reach this clinic’s insurance staff only', () => {
    expect(staffSees(event, viewer(['insurance.view']))).toBe(true)
    expect(staffSees(event, viewer(['settings.organisation']))).toBe(true)
    expect(staffSees(event, viewer(['bookings.view']))).toBe(false)
    expect(staffSees(event, viewer(['insurance.view'], 'other-clinic'))).toBe(false)
    expect(patientSees(event, { accountId: 'acc', patientIds: new Set(['pat']) })).toBe(false)
  })
})
