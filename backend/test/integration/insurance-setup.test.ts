import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { addDays, localDate } from '../../src/modules/scheduling/clinic-time'
import { createOwner, PASSWORD, resetState, signIn, startApp, stopApp, TestContext } from './helpers'

let ctx: TestContext

beforeAll(async () => {
  ctx = await startApp()
})
afterAll(async () => {
  await stopApp(ctx)
})
beforeEach(async () => {
  await resetState(ctx)
})

const SLOW = 240_000
const today = () => localDate(new Date(), 'Asia/Kolkata')

async function clinic(email?: string) {
  const { browser, orgId } = await createOwner(ctx, email)
  const call = (method: 'get' | 'post' | 'put' | 'patch', url: string) => browser[method](url).set('X-Org-Id', orgId)
  const overview = async () => (await call('get', '/v1/insurance/overview').expect(200)).body.data
  const branchId = (await call('get', '/v1/branches').expect(200)).body.data[0].id as string
  const terms = (insurer: string, reference: string, overrides: object = {}) => ({ insurer, tpa: null, reference, startDate: today(), endDate: addDays(today(), 365), documentId: null, ...overrides })
  const setup = (overrides: object = {}) => ({
    accepts: true,
    insurers: [{ name: 'Star Health', listed: true }, { name: 'HDFC ERGO', listed: true }],
    tpas: [{ name: 'Medi Assist', listed: true }],
    agreements: [terms('Star Health', 'STAR-01', { tpa: 'Medi Assist' }), terms('HDFC ERGO', 'HDFC-01')],
    branchIds: [branchId], methods: ['cashless', 'reimbursement'], coverage: ['opd', 'diagnostics'],
    ...overrides,
  })
  const activateAll = async () => {
    for (const agreement of (await overview()).agreements.filter((entry: { status: string }) => entry.status === 'draft')) {
      await call('post', `/v1/insurance/agreements/${agreement.id}/activate`).send({ confirm: true, version: agreement.version }).expect(200)
    }
  }
  const patient = async (fullName: string, mobile: string) =>
    (await call('post', '/v1/patients').send({ title: 'Ms.', fullName, mobile, pinCode: '500084', dateOfBirth: '1992-04-18', gender: 'female', homeBranchId: branchId }).expect(201)).body.data.id as string
  const policy = async (patientId: string, insurerId: string, policyNumber: string, overrides: object = {}) =>
    (await call('post', '/v1/insurance/policies').send({ patientId, insurerId, tpaId: null, policyNumber, memberId: null, holderName: 'Policy Holder', relationship: 'Self', startDate: addDays(today(), -30), expiryDate: addDays(today(), 300), sumInsured: 500000, availableCover: null, policyType: 'Individual', cashless: true, reimbursement: true, ...overrides }).expect(201)).body.data
  const verify = (entry: { id: string; version: number }) => call('post', `/v1/insurance/policies/${entry.id}/verification`).send({ verified: true, version: entry.version }).expect(200)
  return { browser, orgId, branchId, call, overview, terms, setup, activateAll, patient, policy, verify }
}

describe('insurance during registration', () => {
  it('saves a clinic that does not accept insurance', async () => {
    const c = await clinic()
    expect((await c.overview()).acceptsInsurance).toBeNull()
    await c.call('put', '/v1/insurance/setup').send({ accepts: false }).expect(200)
    expect(await c.overview()).toMatchObject({ acceptsInsurance: false, partners: [], agreements: [], totals: { insurers: 0, activeAgreements: 0 }, members: { registered: 0, active: 0 } })
  }, SLOW)

  it('saves insurers, TPAs and agreements, and shows them once activated', async () => {
    const c = await clinic()
    await c.call('put', '/v1/insurance/setup').send(c.setup()).expect(200)
    const drafted = await c.overview()
    expect(drafted.totals).toMatchObject({ insurers: 2, tpas: 1, draftAgreements: 2, activeAgreements: 0, coveredBranches: 0 })

    await c.activateAll()
    const active = await c.overview()
    expect(active.acceptsInsurance).toBe(true)
    expect(active.totals).toEqual({ insurers: 2, tpas: 1, coveredBranches: 1, coveredServices: 2, activeAgreements: 2, draftAgreements: 0, expiredAgreements: 0, endedAgreements: 0 })
    expect(active.agreements.find((entry: { reference: string }) => entry.reference === 'STAR-01')).toMatchObject({ insurer: { name: 'Star Health' }, tpa: { name: 'Medi Assist' }, branches: [{ id: c.branchId }], methods: ['cashless', 'reimbursement'] })

    // Turning insurance off while agreements run would leave claims half possible.
    expect((await c.call('put', '/v1/insurance/setup').send({ accepts: false }).expect(409)).body.error.code).toBe('AGREEMENTS_ACTIVE')

    const star = active.agreements.find((entry: { reference: string }) => entry.reference === 'STAR-01')
    await c.call('post', `/v1/insurance/agreements/${star.id}/end`).send({ confirm: true, version: star.version }).expect(200)
    expect((await c.overview()).totals).toMatchObject({ activeAgreements: 1, endedAgreements: 1 })
  }, SLOW)

  it('counts an agreement past its end date as expired', async () => {
    const c = await clinic()
    await c.call('put', '/v1/insurance/setup').send(c.setup()).expect(200)
    await c.activateAll()
    await ctx.prisma.insuranceAgreement.updateMany({ where: { orgId: c.orgId, reference: 'HDFC-01' }, data: { startDate: new Date('2020-01-01'), endDate: new Date('2020-12-31') } })
    expect((await c.overview()).totals).toMatchObject({ activeAgreements: 1, expiredAgreements: 1 })
  }, SLOW)

  it('updates the same records when the step is saved again', async () => {
    const c = await clinic()
    await Promise.all([c.call('put', '/v1/insurance/setup').send(c.setup()).expect(200), c.call('put', '/v1/insurance/setup').send(c.setup()).expect(200)])
    const first = await c.overview()
    expect(first.partners).toHaveLength(3)
    expect(first.agreements).toHaveLength(2)

    const second = c.setup({ insurers: [{ name: 'star health', listed: true }], tpas: [], agreements: [c.terms('Star Health', 'STAR-02')] })
    await c.call('put', '/v1/insurance/setup').send(second).expect(200)
    const after = await c.overview()
    expect(after.agreements.map((entry: { code: string; reference: string }) => entry.reference)).toEqual(['STAR-02'])
    expect(after.partners.filter((entry: { active: boolean }) => entry.active).map((entry: { name: string }) => entry.name)).toEqual(['Star Health'])
  }, SLOW)

  it('leaves everything as it was when part of the step is wrong', async () => {
    const c = await clinic()
    const other = await clinic('owner-two@aura.test')
    const wrong = [c.setup({ branchIds: [other.branchId] }), c.setup({ agreements: [c.terms('Niva Bupa', 'NB-01')] }), c.setup({ agreements: [c.terms('Star Health', 'S-01', { tpa: 'Vidal' })] })]
    for (const body of wrong) await c.call('put', '/v1/insurance/setup').send(body).expect(422)
    expect(await c.overview()).toMatchObject({ acceptsInsurance: null, partners: [], agreements: [] })
  }, SLOW)
})

describe('insurance members', () => {
  it('counts people once and separates registered from active', async () => {
    const c = await clinic()
    await c.call('put', '/v1/insurance/setup').send(c.setup()).expect(200)
    const { partners } = await c.overview()
    const star = partners.find((entry: { name: string }) => entry.name === 'Star Health').id
    const hdfc = partners.find((entry: { name: string }) => entry.name === 'HDFC ERGO').id
    const [asha, ravi, meera] = [await c.patient('Asha Rao', '9845211001'), await c.patient('Ravi Iyer', '9845211002'), await c.patient('Meera Nair', '9845211003')]

    await c.verify(await c.policy(asha, star, 'STAR-A1'))
    await c.policy(asha, star, 'STAR-A2')
    await c.verify(await c.policy(asha, hdfc, 'HDFC-A1'))
    await c.policy(ravi, star, 'STAR-R1')
    await c.verify(await c.policy(meera, hdfc, 'HDFC-M1', { startDate: addDays(today(), -400), expiryDate: addDays(today(), -10) }))

    const { members } = await c.overview()
    expect(members).toMatchObject({ registered: 3, active: 1 })
    const of = (id: string) => members.byPartner.find((entry: { partnerId: string }) => entry.partnerId === id)
    expect(of(star)).toMatchObject({ registered: 2, active: 1 })
    expect(of(hdfc)).toMatchObject({ registered: 2, active: 1 })

    const register = async (query: string) => (await c.call('get', `/v1/insurance/policies/register?${query}`).expect(200)).body
    expect((await register('')).meta.total).toBe(5)
    expect((await register('state=expired')).data).toMatchObject([{ patient: { fullName: 'Meera Nair' }, expired: true }])
    expect((await register('state=active')).meta.total).toBe(2)
    expect((await register(`insurerId=${star}&query=ravi`)).data).toMatchObject([{ policyNumber: 'STAR-R1' }])
    expect((await register('pageSize=2&page=3')).data).toHaveLength(1)
  }, SLOW)
})

describe('clinic isolation', () => {
  it('never shows or changes another clinic’s insurance', async () => {
    const a = await clinic()
    const b = await clinic('owner-two@aura.test')
    await a.call('put', '/v1/insurance/setup').send(a.setup()).expect(200)
    await a.activateAll()
    const own = await a.overview()
    const insurer = own.partners.find((entry: { type: string }) => entry.type === 'insurer')
    const policy = await a.policy(await a.patient('Asha Rao', '9845211001'), insurer.id, 'STAR-A1')

    expect(await b.overview()).toMatchObject({ acceptsInsurance: null, partners: [], agreements: [], members: { registered: 0, active: 0, byPartner: [] } })
    expect((await b.call('get', '/v1/insurance/policies/register').expect(200)).body.data).toEqual([])
    expect((await b.call('get', '/v1/insurance/claims').expect(200)).body.data).toEqual([])
    await b.call('get', `/v1/insurance/policies?patientId=${policy.patientId}`).expect(404)
    await b.call('post', `/v1/insurance/policies/${policy.id}/verification`).send({ verified: true, version: policy.version }).expect(404)
    await b.call('post', `/v1/insurance/agreements/${own.agreements[0].id}/end`).send({ confirm: true, version: own.agreements[0].version }).expect(404)
    await b.call('patch', `/v1/insurance/partners/${insurer.id}`).send({ active: false }).expect(404)

    // Naming clinic A in the header does not help someone who is not a member of it.
    for (const url of ['/v1/insurance/overview', '/v1/insurance/policies/register']) expect((await b.browser.get(url).set('X-Org-Id', a.orgId)).status).toBeGreaterThanOrEqual(403)
    expect((await b.browser.put('/v1/insurance/setup').set('X-Org-Id', a.orgId).send({ accepts: false })).status).toBeGreaterThanOrEqual(403)
    expect((await a.overview()).totals).toEqual(own.totals)
  }, SLOW)

  it('keeps setup and the overview with administrators', async () => {
    const c = await clinic()
    const roles = (await c.call('get', '/v1/roles').expect(200)).body.data as Array<{ id: string; name: string }>
    await c.call('post', '/v1/invitations').send({ email: 'desk@aura.test', roleIds: [roles.find((role) => role.name === 'Front Desk & Reception')!.id] }).expect(201)
    await ctx.browser().post('/v1/invitations/accept-new').send({ token: ctx.mail.lastInvitationToken('desk@aura.test'), fullName: 'Front Desk', password: PASSWORD }).expect(201)
    const desk = ctx.browser()
    await signIn(desk, 'desk@aura.test')
    await desk.get('/v1/insurance/overview').set('X-Org-Id', c.orgId).expect(403)
    await desk.put('/v1/insurance/setup').set('X-Org-Id', c.orgId).send({ accepts: false }).expect(403)
    await desk.get('/v1/insurance/policies/register').set('X-Org-Id', c.orgId).expect(200)
  }, SLOW)
})
