import { describe, expect, it } from 'vitest'
import { coverageRows, insuranceTiles, providerRows, tpaRows } from './overviewView'
import { draftFrom, keyOf, lockedKeys, partnerChoices, setupRequest, togglePartner, validateSetup } from './setupDraft'
import { agreementFileError, validateUnlistedPartner } from './validation'

const STAR = { id: 'p-star', name: 'Star Health', type: 'insurer', listed: true, active: true }
const HDFC = { id: 'p-hdfc', name: 'HDFC ERGO', type: 'insurer', listed: true, active: true }
const MEDI = { id: 'p-mdi', name: 'Medi Assist', type: 'tpa', listed: true, active: true }
const BRANCHES = [{ id: 'b-main', name: 'Main Clinic' }, { id: 'b-kdp', name: 'Kondapur Clinic' }]
const agreement = (overrides = {}) => ({ id: 'a-1', reference: 'STAR-01', status: 'active', startDate: '2026-01-01', endDate: '2027-01-01', insurer: STAR, tpa: MEDI, branches: [BRANCHES[0]], methods: ['cashless'], coverage: ['opd'], document: null, ...overrides })
const saved = (overrides = {}) => ({ acceptsInsurance: null, partners: [], agreements: [], ...overrides })
const star = keyOf('insurer', 'Star Health')
const hdfc = keyOf('insurer', 'HDFC ERGO')
const medi = keyOf('tpa', 'Medi Assist')
const terms = (overrides = {}) => ({ later: false, tpaKey: '', reference: 'STAR-01', startDate: '2026-01-01', endDate: '2027-01-01', file: null, document: null, ...overrides })
const draft = (overrides = {}) => ({ accepts: 'yes', keys: [star, medi], terms: { [star]: terms({ tpaKey: medi }) }, methods: ['cashless'], branchIds: ['b-main'], services: ['opd'], ...overrides })

describe('insurance setup answers', () => {
  it('starts empty for a new clinic, with its only branch chosen', () => {
    expect(draftFrom(saved(), [BRANCHES[0]])).toEqual({ accepts: '', keys: [], terms: {}, methods: [], branchIds: ['b-main'], services: [] })
    expect(draftFrom(saved(), BRANCHES).branchIds).toEqual([])
  })

  it('starts from the saved drafts and keeps partners of an active agreement', () => {
    const before = saved({ acceptsInsurance: true, partners: [STAR, HDFC, MEDI], agreements: [agreement(), agreement({ id: 'a-2', insurer: HDFC, tpa: null, reference: 'HDFC-01', status: 'draft' })] })
    const started = draftFrom(before, BRANCHES)
    expect(started.accepts).toBe('yes')
    expect(started.terms[hdfc]).toMatchObject({ later: false, reference: 'HDFC-01' })
    expect(started.terms[star].later).toBe(true)
    expect([...lockedKeys(before)]).toEqual([star, medi])
  })

  it('checks each answer, and nothing more when insurance is not accepted', () => {
    expect(validateSetup(draft({ accepts: '' }))).toHaveProperty('accepts')
    expect(validateSetup(draft({ accepts: 'no', keys: [] }))).toEqual({})
    expect(validateSetup(draft({ keys: [] }))).toEqual({ insurers: expect.any(String) })
    expect(validateSetup(draft())).toEqual({})
    expect(validateSetup(draft({ terms: { [star]: terms({ endDate: '2025-01-01' }) }, methods: [], branchIds: [], services: [] }))).toEqual({
      terms: { [star]: { endDate: expect.any(String) } }, methods: expect.any(String), branches: expect.any(String), services: expect.any(String),
    })
    expect(validateSetup(draft({ terms: { [star]: terms({ later: true, reference: '' }) }, methods: [], branchIds: [], services: [] }))).toEqual({})
  })

  it('refuses the same reference twice', () => {
    const errors = validateSetup(draft({ keys: [star, hdfc], terms: { [star]: terms(), [hdfc]: terms({ reference: 'star-01' }) } }))
    expect(errors.terms).toEqual({ [hdfc]: { reference: expect.any(String) } })
  })

  it('falls back to the insurer when the TPA is removed', () => {
    expect(togglePartner(draft(), medi).terms[star].tpaKey).toBe('')
  })

  it('builds the request', () => {
    const partners = partnerChoices(saved({ partners: [STAR, MEDI] }))
    expect(setupRequest(draft({ accepts: 'no' }), partners)).toEqual({ accepts: false })
    expect(setupRequest(draft(), partners, { [star]: 'doc-1' })).toEqual({
      accepts: true, insurers: [{ name: 'Star Health', listed: true }], tpas: [{ name: 'Medi Assist', listed: true }],
      agreements: [{ insurer: 'Star Health', tpa: 'Medi Assist', reference: 'STAR-01', startDate: '2026-01-01', endDate: '2027-01-01', documentId: 'doc-1' }],
      branchIds: ['b-main'], methods: ['cashless'], coverage: ['opd'],
    })
  })

  it('checks typed names and the agreement file', () => {
    expect(validateUnlistedPartner(' star health ', ['Star Health'])).not.toBe('')
    expect(validateUnlistedPartner('Care Health', ['Star Health'])).toBe('')
    expect(agreementFileError({ name: 'a.png', type: 'image/png', size: 10 })).not.toBe('')
    expect(agreementFileError({ name: 'a.pdf', type: 'application/pdf', size: 11 * 1024 * 1024 })).not.toBe('')
    expect(agreementFileError({ name: 'a.pdf', type: 'application/pdf', size: 10 })).toBe('')
  })
})

describe('insurance overview', () => {
  const overview = {
    acceptsInsurance: true,
    partners: [STAR, HDFC, MEDI, { id: 'p-old', name: 'Old Insurer', type: 'insurer', listed: false, active: false }],
    agreements: [agreement({ id: 'a-2', status: 'expired', reference: 'STAR-00' }), agreement(), agreement({ id: 'a-3', insurer: HDFC, tpa: null, status: 'draft', reference: 'HDFC-01' })],
    branches: BRANCHES,
    totals: { insurers: 2, tpas: 1, coveredBranches: 1, coveredServices: 1, activeAgreements: 1, draftAgreements: 1, expiredAgreements: 1, endedAgreements: 0 },
    members: { registered: 3, active: 2, byPartner: [{ partnerId: 'p-star', registered: 3, active: 2 }] },
  }

  it('gives the eight figures, telling registered members from active ones', () => {
    const tiles = insuranceTiles(overview)
    expect(tiles.map((tile) => tile.value)).toEqual(['Enabled', 2, 1, 1, 1, 1, 1, 3])
    expect(tiles[5].hint).toBe('1 draft to activate')
    expect(tiles[7].hint).toBe('2 active (verified and in date)')
    expect(insuranceTiles({ ...overview, acceptsInsurance: null })[0]).toMatchObject({ value: 'Disabled', hint: 'Not configured yet' })
    expect(insuranceTiles({ ...overview, acceptsInsurance: false })[0].hint).toBeUndefined()
  })

  it('shows each insurer with its active agreement first, leaving out unused ones', () => {
    expect(providerRows(overview).map((row) => [row.name, row.agreement.reference, row.others, row.members.registered])).toEqual([['Star Health', 'STAR-01', 1, 3], ['HDFC ERGO', 'HDFC-01', 0, 0]])
    expect(tpaRows(overview)).toMatchObject([{ name: 'Medi Assist', insurers: ['Star Health'] }])
  })

  it('counts only active agreements as cover', () => {
    const { branches, services } = coverageRows(overview)
    expect(branches.map((branch) => branch.insurers)).toEqual([['Star Health'], []])
    expect(services.filter((service) => service.insurers.length).map((service) => service.id)).toEqual(['opd'])
  })
})
