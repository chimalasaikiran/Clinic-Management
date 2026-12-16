import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { addDays, localDate } from '../../src/modules/scheduling/clinic-time'
import { Browser, createOwner, PASSWORD, resetState, signIn, startApp, stopApp, TestContext } from './helpers'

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

const today = () => localDate(new Date(), 'Asia/Kolkata')
const PDF = Buffer.from('%PDF-1.4 test')
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])

// A clinic with an active Star Health agreement (through Medi Assist) at its main branch, covering OPD only.
async function clinic() {
  const { browser, orgId } = await createOwner(ctx)
  const as = (b: Browser) => ({
    browser: b,
    get: (url: string) => b.get(url).set('X-Org-Id', orgId),
    post: (url: string) => b.post(url).set('X-Org-Id', orgId),
    patch: (url: string) => b.patch(url).set('X-Org-Id', orgId),
    put: (url: string) => b.put(url).set('X-Org-Id', orgId),
    delete: (url: string) => b.delete(url).set('X-Org-Id', orgId),
  })
  const owner = as(browser)
  const branchId = (await owner.get('/v1/branches').expect(200)).body.data[0].id as string
  const patient = async (fullName: string, mobile: string) =>
    (await owner.post('/v1/patients').send({ title: 'Ms.', fullName, mobile, pinCode: '500084', dateOfBirth: '1992-04-18', gender: 'female', homeBranchId: branchId }).expect(201)).body.data.id as string
  const patientId = await patient('Ananya Sharma', '9845211029')
  const service = async (code: string, category: string, price: number) =>
    (await owner.post('/v1/billing/services').send({ code, name: `${category} service`, category, status: 'active', price, taxTreatment: 'exempt', taxConfig: 'Healthcare services — Exempt', prices: [{ branchId, price: null }] }).expect(201)).body.data.id as string
  const consult = await service('SRV-CON', 'Consultation', 8000)
  const scan = await service('SRV-LAB', 'Diagnostic & Lab', 2000)
  const invoice = async (services = [consult], forPatient = patientId) =>
    (await owner.post('/v1/billing/invoices').send({ patientId: forPatient, payer: 'Insurance / TPA', model: 'Consolidated', invoiceDate: today(), dueDate: addDays(today(), 7), items: services.map((serviceId) => ({ serviceId, quantity: 1 })) }).expect(201)).body.data.id as string

  await owner.post('/v1/insurance/partners').send({ name: 'Star Health', type: 'insurer', listed: true }).expect(201)
  const { partners } = (await owner.post('/v1/insurance/partners').send({ name: 'Medi Assist', type: 'tpa', listed: true }).expect(201)).body.data
  const insurerId = partners.find((entry: { type: string }) => entry.type === 'insurer').id as string
  const tpaId = partners.find((entry: { type: string }) => entry.type === 'tpa').id as string
  const agreement = async (overrides: object = {}) => {
    const draft = (await owner.post('/v1/insurance/agreements').send({ insurerId, tpaId, reference: `REF-${Math.random()}`, startDate: today(), endDate: addDays(today(), 365), branchIds: [branchId], methods: ['cashless', 'reimbursement'], coverage: ['opd'], ...overrides }).expect(201)).body.data
    return (await owner.post(`/v1/insurance/agreements/${draft.id}/activate`).send({ confirm: true, version: draft.version }).expect(200)).body.data as { id: string; version: number }
  }
  const policyBody = (overrides: object = {}) => ({
    patientId, insurerId, tpaId, policyNumber: 'SH-2026-00123456', memberId: 'MEM-778899', holderName: 'Ananya Sharma', relationship: 'Self', startDate: addDays(today(), -100), expiryDate: addDays(today(), 200),
    sumInsured: 500000, availableCover: 450000, policyType: 'Individual', cashless: true, reimbursement: true, ...overrides,
  })
  const policy = async (overrides: object = {}) => (await owner.post('/v1/insurance/policies').send(policyBody(overrides)).expect(201)).body.data

  const member = async (email: string, role: string) => {
    const roles = (await owner.get('/v1/roles').expect(200)).body.data as Array<{ id: string; name: string }>
    await owner.post('/v1/invitations').send({ email, roleIds: [roles.find((entry) => entry.name === role)!.id] }).expect(201)
    await ctx.browser().post('/v1/invitations/accept-new').send({ token: ctx.mail.lastInvitationToken(email), fullName: role, password: PASSWORD }).expect(201)
    const own = ctx.browser()
    await signIn(own, email)
    return as(own)
  }
  return { owner, orgId, branchId, patientId, patient, consult, scan, invoice, insurerId, tpaId, agreement, policyBody, policy, member }
}

const SLOW = 180_000

describe('patient policies', () => {
  it('lets the browser send the file name header with an upload', async () => {
    const res = await ctx.browser().options('/v1/insurance/policies/1/documents').set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'content-type,x-file-name,x-org-id')
    expect(String(res.headers['access-control-allow-headers']).toLowerCase()).toContain('x-file-name')
  })

  it('lets reception add, document and verify policies, and keeps their history', async () => {
    const c = await clinic()
    const desk = await c.member('desk@aura.test', 'Front Desk & Reception')
    expect((await desk.get('/v1/insurance/partners').expect(200)).body.data).toHaveLength(2)

    const policy = (await desk.post('/v1/insurance/policies').send(c.policyBody()).expect(201)).body.data
    expect(policy).toMatchObject({ policyNumber: 'SH-2026-00123456', insurer: { name: 'Star Health' }, tpa: { name: 'Medi Assist' }, verification: 'pending', expired: false, sumInsured: 500000 })
    expect((await desk.post('/v1/insurance/policies').send(c.policyBody({ policyNumber: 'sh-2026-00123456' })).expect(409)).body.error.code).toBe('POLICY_EXISTS')
    await desk.post('/v1/insurance/policies').send(c.policyBody({ policyNumber: 'SH-OLD-1', expiryDate: addDays(today(), -1) })).expect(201)
    expect((await desk.post('/v1/insurance/policies').send(c.policyBody({ policyNumber: 'SH-X', insurerId: c.tpaId })).expect(422)).body.error.code).toBe('INSURER_UNKNOWN')

    const withCard = (await desk.post(`/v1/insurance/policies/${policy.id}/documents?kind=card_front`).set('Content-Type', 'image/png').set('X-File-Name', 'card.png').send(PNG).expect(201)).body.data
    expect(withCard.documents).toMatchObject([{ kind: 'card_front', fileName: 'card.png', mimeType: 'image/png' }])
    await desk.post(`/v1/insurance/policies/${policy.id}/documents?kind=card_back`).set('Content-Type', 'image/png').send(Buffer.from('not an image')).expect(422)
    const file = await desk.browser.get(`/v1/insurance/policies/documents/${withCard.documents[0].id}?orgId=${c.orgId}&download=1`).expect(200)
    expect(file.headers['content-type']).toBe('image/png')
    expect(file.headers['content-disposition']).toContain('attachment')

    const verified = (await desk.post(`/v1/insurance/policies/${policy.id}/verification`).send({ verified: true, version: 1 }).expect(200)).body.data
    expect(verified).toMatchObject({ verification: 'verified', verifiedBy: 'Front Desk & Reception' })
    const { patientId: _patientId, ...fields } = c.policyBody({ sumInsured: 700000 })
    const edited = (await desk.patch(`/v1/insurance/policies/${policy.id}`).send({ ...fields, version: verified.version }).expect(200)).body.data
    expect(edited).toMatchObject({ sumInsured: 700000, verification: 'pending', verifiedBy: null })
    expect((await desk.patch(`/v1/insurance/policies/${policy.id}`).send({ ...fields, version: verified.version }).expect(409)).body.error.code).toBe('POLICY_CHANGED')
    await desk.post(`/v1/insurance/policies/${policy.id}/archive`).send({ archived: true, version: edited.version }).expect(200)

    const history = (await desk.get(`/v1/insurance/policies/${policy.id}/history`).expect(200)).body.data
    expect(history.map((entry: { action: string }) => entry.action.replace('insurance.policy_', ''))).toEqual(['archived', 'updated', 'verified', 'document_added', 'added'])
    expect(history[1].details).toEqual({ changed: ['sumInsured'] })
    const list = (await desk.get(`/v1/insurance/policies?patientId=${c.patientId}`).expect(200)).body.data
    expect(list.find((entry: { policyNumber: string }) => entry.policyNumber === 'SH-OLD-1').expired).toBe(true)
  }, SLOW)

  it('hides policies, cards and claims from people who should not see them', async () => {
    const c = await clinic()
    const agreement = await c.agreement()
    const policy = await c.policy()
    const card = (await c.owner.post(`/v1/insurance/policies/${policy.id}/documents?kind=card_front`).set('Content-Type', 'image/png').send(PNG).expect(201)).body.data.documents[0]
    const claim = (await c.owner.post('/v1/insurance/claims').send({ invoiceId: await c.invoice(), policyId: policy.id, agreementId: agreement.id, method: 'cashless', treatment: 'Consultation', requestedAmount: 8000 }).expect(201)).body.data

    // No insurance permission at all.
    const nurse = await c.member('nurse@aura.test', 'Nurse')
    await nurse.get(`/v1/insurance/policies?patientId=${c.patientId}`).expect(403)
    await nurse.browser.get(`/v1/insurance/policies/documents/${card.id}?orgId=${c.orgId}`).expect(403)
    await ctx.browser().get(`/v1/insurance/policies/documents/${card.id}?orgId=${c.orgId}`).expect(401)

    // A therapist reaches only the patients booked with them, read-only and with the number masked.
    const therapist = await c.member('therapist@aura.test', 'Clinician')
    const members = (await c.owner.get('/v1/practitioners/candidates').expect(200)).body.data as Array<{ membershipId: string; email: string }>
    const membershipId = members.find((entry) => entry.email === 'therapist@aura.test')!.membershipId
    const doctor = (await c.owner.post('/v1/practitioners').send({ membershipId, displayName: 'Dr. Rahul Mehta', specialty: 'Physiotherapy', department: 'Rehabilitation', slotMinutes: 30 }).expect(201)).body.data
    await therapist.get(`/v1/insurance/policies?patientId=${c.patientId}`).expect(404)
    await therapist.browser.get(`/v1/insurance/policies/documents/${card.id}?orgId=${c.orgId}`).expect(404)
    await therapist.get(`/v1/insurance/claims/${claim.id}`).expect(404)
    expect((await therapist.get('/v1/insurance/claims').expect(200)).body.meta.total).toBe(0)

    const { orgId } = c
    const { id: userId } = await ctx.prisma.user.findFirstOrThrow({ where: { email: 'owner@aura.test' }, select: { id: true } })
    await ctx.prisma.appointment.create({
      data: { orgId, reference: 'APT-TEST', patientId: c.patientId, practitionerId: doctor.id, branchId: c.branchId, startsAt: new Date(), endsAt: new Date(Date.now() + 1_800_000), status: 'completed', type: 'consultation', channel: 'reception', reason: 'Review', bookedById: userId } as never,
    })
    const [seen] = (await therapist.get(`/v1/insurance/policies?patientId=${c.patientId}`).expect(200)).body.data
    expect(seen).toMatchObject({ policyNumber: '••••3456', memberId: '••••8899' })
    expect((await therapist.get(`/v1/insurance/claims/${claim.id}`).expect(200)).body.data.policyNumber).toBe('••••3456')
    await therapist.post('/v1/insurance/policies').send(c.policyBody({ policyNumber: 'SH-NEW' })).expect(403)
    await therapist.post(`/v1/insurance/claims/${claim.id}/status`).send({ to: 'submitted', insurerReference: 'X', version: 1 }).expect(403)
    await therapist.post(`/v1/insurance/claims/${claim.id}/documents?kind=treatment_notes`).set('Content-Type', 'application/pdf').send(PDF).expect(201)
    await therapist.post(`/v1/insurance/claims/${claim.id}/documents?kind=invoice`).set('Content-Type', 'application/pdf').send(PDF).expect(403)
  }, SLOW)
})

describe('claims', () => {
  it('takes a claim from invoice to settlement and never touches the invoice', async () => {
    const c = await clinic()
    const agreement = await c.agreement()
    const policy = await c.policy()
    const invoiceId = await c.invoice([c.consult, c.scan])
    const desk = await c.member('desk@aura.test', 'Front Desk & Reception')
    const ledger = async () => (await c.owner.get('/v1/billing/ledger').expect(200)).body.data
    const before = await ledger()

    expect((await desk.get('/v1/insurance/claims/invoices?query=ananya').expect(200)).body.data).toMatchObject([{ id: invoiceId, total: 10000, balance: 10000, policies: 1 }])
    const options = (await desk.get(`/v1/insurance/claims/options?invoiceId=${invoiceId}`).expect(200)).body.data
    // The scan is not covered by an OPD-only agreement, so ₹8,000 of ₹10,000 can be claimed.
    expect(options.policies[0]).toMatchObject({ issues: [], agreements: [{ issues: [], methods: [{ method: 'cashless', claimable: 8000 }, { method: 'reimbursement', claimable: 8000 }] }] })

    const body = { invoiceId, policyId: policy.id, agreementId: agreement.id, method: 'cashless', treatment: 'Consultation and review', requestedAmount: 8000, staffNotes: 'Card checked' }
    expect((await desk.post('/v1/insurance/claims').send({ ...body, requestedAmount: 8000.01 }).expect(422)).body.error.code).toBe('AMOUNT_TOO_HIGH')
    const claim = (await desk.post('/v1/insurance/claims').send(body).expect(201)).body.data
    expect(claim).toMatchObject({ reference: 'CLM-000001', status: 'draft', invoiceAmount: 10000, requestedAmount: 8000, insurer: { name: 'Star Health' }, tpa: { name: 'Medi Assist' }, policyNumber: 'SH-2026-00123456', nextStatuses: ['submitted'] })
    expect((await desk.post('/v1/insurance/claims').send(body).expect(409)).body.error.code).toBe('INVOICE_CLAIMED')
    const draft = (await desk.patch(`/v1/insurance/claims/${claim.id}`).send({ ...body, requestedAmount: 7500, version: 1 }).expect(200)).body.data
    expect(draft).toMatchObject({ requestedAmount: 7500, version: 2 })

    // Reception prepares the draft; billing submits it.
    await desk.post(`/v1/insurance/claims/${claim.id}/status`).send({ to: 'submitted', insurerReference: 'STAR-9', version: 2 }).expect(403)
    const billing = await c.member('billing@aura.test', 'Accountant / Billing')
    const move = (send: object) => billing.post(`/v1/insurance/claims/${claim.id}/status`).send(send)
    expect((await move({ to: 'approved', approvedAmount: 100, decidedOn: today(), version: 2 }).expect(409)).body.error.code).toBe('INVALID_STATUS_CHANGE')
    expect((await move({ to: 'submitted', version: 2 }).expect(422)).body.error.code).toBe('REFERENCE_REQUIRED')
    expect((await move({ to: 'submitted', tpaReference: 'MA-551', submittedOn: addDays(today(), 1), version: 2 }).expect(422)).body.error.code).toBe('DATE_IN_FUTURE')
    expect((await move({ to: 'submitted', tpaReference: 'MA-551', version: 2 }).expect(200)).body.data).toMatchObject({ status: 'submitted', submittedOn: today(), tpaReference: 'MA-551' })
    expect((await desk.patch(`/v1/insurance/claims/${claim.id}`).send({ ...body, version: 3 }).expect(409)).body.error.code).toBe('CLAIM_LOCKED')
    expect((await desk.delete(`/v1/insurance/claims/${claim.id}`).expect(409)).body.error.code).toBe('CLAIM_LOCKED')

    await move({ to: 'query', version: 3 }).expect(400)
    await move({ to: 'query', queryDetails: 'Send the prescription', version: 3 }).expect(200)
    const uploaded = (await desk.post(`/v1/insurance/claims/${claim.id}/documents?kind=prescription`).set('Content-Type', 'application/pdf').set('X-File-Name', 'rx.pdf').send(PDF).expect(201)).body.data
    await billing.browser.get(`/v1/insurance/claims/documents/${uploaded.documents[0].id}?orgId=${c.orgId}`).expect(200)
    await move({ to: 'submitted', remarks: 'Prescription sent', version: 4 }).expect(200)

    // The agreement ends; the claim already with the insurer carries on.
    const ended = (await c.owner.post(`/v1/insurance/agreements/${agreement.id}/end`).send({ confirm: true, version: agreement.version }).expect(200)).body.data
    expect(ended).toMatchObject({ status: 'ended', endedBy: 'Siddharth Verma', endedOn: today() })

    expect((await move({ to: 'approved', approvedAmount: 7501, decidedOn: today(), version: 5 }).expect(422)).body.error.code).toBe('APPROVED_TOO_HIGH')
    expect((await move({ to: 'approved', approvedAmount: 7000, patientResponsibility: 3000.01, decidedOn: today(), version: 5 }).expect(422)).body.error.code).toBe('PATIENT_SHARE_TOO_HIGH')
    await move({ to: 'approved', approvedAmount: 7000, patientResponsibility: 3000, decidedOn: today(), version: 5 }).expect(200)
    const summary = async () => (await billing.get('/v1/insurance/claims/summary').expect(200)).body.data
    expect(await summary()).toMatchObject({ counts: { total: 1, approved: 1, underReview: 0 }, amounts: { outstanding: 7000, outstandingApproved: 7000 } })

    const settlement = { to: 'settled', settledAmount: 6300, settledOn: today(), settlementReference: 'UTR-889', version: 6 }
    expect((await move(settlement).expect(422)).body.error.code).toBe('SHORTFALL_UNEXPLAINED')
    const settled = (await move({ ...settlement, remarks: 'TDS at 10%' }).expect(200)).body.data
    expect(settled).toMatchObject({ status: 'settled', settledAmount: 6300, settledOn: today(), agreement: { status: 'ended' }, nextStatuses: [] })
    expect(settled.history.map((entry: { fromStatus: string | null; toStatus: string; changedBy: string }) => [entry.fromStatus, entry.toStatus, entry.changedBy])).toEqual([
      ['approved', 'settled', 'Accountant / Billing'], ['submitted', 'approved', 'Accountant / Billing'], ['query', 'submitted', 'Accountant / Billing'],
      ['submitted', 'query', 'Accountant / Billing'], ['draft', 'submitted', 'Accountant / Billing'], [null, 'draft', 'Front Desk & Reception'],
    ])
    expect(await summary()).toMatchObject({ counts: { settled: 1 }, amounts: { outstanding: 0, settledAmount: 6300 } })
    const after = await ledger()
    expect([after.invoices, after.payments]).toEqual([before.invoices, before.payments])
  }, SLOW)

  it('refuses policies, agreements, branches and services that do not qualify', async () => {
    const c = await clinic()
    const agreement = await c.agreement()
    const policy = await c.policy()
    const invoiceId = await c.invoice()
    const claim = (overrides: object) => c.owner.post('/v1/insurance/claims').send({ invoiceId, policyId: policy.id, agreementId: agreement.id, method: 'cashless', treatment: 'Consultation', requestedAmount: 100, ...overrides })
    const refused = async (overrides: object, code: string, message?: string) => {
      const { error } = (await claim(overrides).expect(422)).body
      expect(error.code).toBe(code)
      if (message) expect(error.message).toBe(message)
    }

    const expired = await c.policy({ policyNumber: 'SH-OLD-1', expiryDate: addDays(today(), -1) })
    await refused({ policyId: expired.id }, 'POLICY_NOT_USABLE', 'This policy has expired.')
    const otherPatient = await c.patient('Meera Iyer', '9845211030')
    await refused({ policyId: (await c.policy({ patientId: otherPatient })).id }, 'POLICY_UNKNOWN')

    const elsewhere = (await c.owner.post('/v1/configuration/branches').send({ name: 'Kondapur', code: 'KDP', addressLine1: 'Hitec City Road', city: 'Hyderabad', state: 'Telangana', pinCode: '500084', facilityType: 'Clinic' }).expect(201)).body.data.id
    await refused({ agreementId: (await c.agreement({ branchIds: [elsewhere] })).id }, 'AGREEMENT_NOT_USABLE', 'The agreement does not cover this branch.')
    await refused({ agreementId: (await c.agreement({ coverage: ['daycare'] })).id }, 'AGREEMENT_NOT_USABLE', 'The agreement does not cover the services on this invoice.')
    await refused({ agreementId: (await c.agreement({ methods: ['reimbursement'] })).id }, 'METHOD_NOT_ALLOWED')

    // Lapsed yesterday, though still stored as active: shown as expired, refused for claims, and its partners are free.
    const lapsed = await c.agreement()
    await ctx.prisma.insuranceAgreement.update({ where: { id: lapsed.id }, data: { startDate: new Date(`${addDays(today(), -30)}T00:00:00Z`), endDate: new Date(`${addDays(today(), -1)}T00:00:00Z`) } })
    const overview = (await c.owner.get('/v1/insurance').expect(200)).body.data
    expect(overview.agreements.find((entry: { id: string }) => entry.id === lapsed.id).status).toBe('expired')
    await refused({ agreementId: lapsed.id }, 'AGREEMENT_NOT_USABLE', 'The agreement is not active.')

    // Paid in full: nothing left for the insurer to pay the clinic, but the patient can be reimbursed.
    await c.owner.post('/v1/billing/payments').send({ patientId: c.patientId, amount: 8000, channel: 'Cash Desk', payer: 'Patient Direct (Self)', purpose: 'charges', allocations: [{ invoiceId, amount: 8000 }] }).expect(201)
    await refused({}, 'AMOUNT_TOO_HIGH')
    const draft = (await claim({ method: 'reimbursement', requestedAmount: 8000 }).expect(201)).body.data

    // A draft whose agreement has ended since cannot be submitted.
    await c.owner.post(`/v1/insurance/agreements/${agreement.id}/end`).send({ confirm: true, version: agreement.version }).expect(200)
    const late = await c.owner.post(`/v1/insurance/claims/${draft.id}/status`).send({ to: 'submitted', insurerReference: 'STAR-1', version: 1 }).expect(422)
    expect(late.body.error.code).toBe('AGREEMENT_NOT_USABLE')
    await c.owner.delete(`/v1/insurance/claims/${draft.id}`).expect(204)
    await c.owner.get(`/v1/insurance/claims/${draft.id}`).expect(404)
  }, SLOW)

  it('finds, filters and reports claims, and lets a rejected invoice be claimed again', async () => {
    const c = await clinic()
    const agreement = await c.agreement()
    const policy = await c.policy()
    const direct = await c.agreement({ tpaId: null })
    const directPolicy = await c.policy({ policyNumber: 'SH-DIRECT', tpaId: null })
    const create = async (invoiceId: string, overrides: object = {}) =>
      (await c.owner.post('/v1/insurance/claims').send({ invoiceId, policyId: policy.id, agreementId: agreement.id, method: 'cashless', treatment: 'Consultation', requestedAmount: 5000, ...overrides }).expect(201)).body.data
    const invoiceId = await c.invoice()
    const first = await create(invoiceId)
    await c.owner.post(`/v1/insurance/claims/${first.id}/status`).send({ to: 'submitted', insurerReference: 'STAR-77', version: 1 }).expect(200)
    await c.owner.post(`/v1/insurance/claims/${first.id}/status`).send({ to: 'rejected', rejectionReason: 'Waiting period', decidedOn: today(), version: 2 }).expect(200)
    const again = await create(invoiceId, { requestedAmount: 6000 })
    await c.owner.post(`/v1/insurance/claims/${again.id}/status`).send({ to: 'submitted', insurerReference: 'STAR-78', version: 1 }).expect(200)
    await create(await c.invoice(), { agreementId: direct.id, policyId: directPolicy.id })

    const list = async (query: string) => (await c.owner.get(`/v1/insurance/claims?${query}`).expect(200)).body
    expect((await list('pageSize=2&sort=reference&order=asc')).data.map((row: { reference: string }) => row.reference)).toEqual(['CLM-000001', 'CLM-000002'])
    expect((await list('pageSize=2')).meta).toMatchObject({ total: 3, page: 1, pageSize: 2 })
    expect((await list('query=star-77')).meta.total).toBe(1)
    expect((await list('query=INV-000001')).meta.total).toBe(2)
    expect((await list('status=under_review')).meta.total).toBe(1)
    expect((await list(`tpaId=${c.tpaId}`)).meta.total).toBe(2)
    expect((await list(`from=${today()}&to=${today()}`)).meta.total).toBe(3)
    expect((await list(`to=${addDays(today(), -1)}`)).meta.total).toBe(0)

    const report = (await c.owner.get('/v1/insurance/claims/report').expect(200)).body.data
    expect(report.totals).toMatchObject({ counts: { total: 3, draft: 1, submitted: 1, rejected: 1 }, amounts: { outstanding: 6000, outstandingRequested: 6000 } })
    expect(report.tpas.map((row: { name: string; counts: { total: number } }) => [row.name, row.counts.total])).toEqual([['Medi Assist', 2], ['No TPA (direct with insurer)', 1]])
    expect((await c.owner.get('/v1/insurance/claims/export?status=rejected').expect(200)).body.data).toMatchObject([{ reference: 'CLM-000001', status: 'rejected' }])

    // Two people claiming the same invoice at once: one claim is made.
    const contested = await c.invoice()
    const body = { invoiceId: contested, policyId: policy.id, agreementId: agreement.id, method: 'cashless', treatment: 'Consultation', requestedAmount: 100 }
    const results = await Promise.all([c.owner.post('/v1/insurance/claims').send(body), c.owner.post('/v1/insurance/claims').send(body)])
    expect(results.map((res) => res.status).sort()).toEqual([201, 409])
  }, SLOW)

  it('keeps branch staff to their branches and other clinics out', async () => {
    const c = await clinic()
    const agreement = await c.agreement()
    const policy = await c.policy()
    const claim = (await c.owner.post('/v1/insurance/claims').send({ invoiceId: await c.invoice(), policyId: policy.id, agreementId: agreement.id, method: 'cashless', treatment: 'Consultation', requestedAmount: 100 }).expect(201)).body.data
    const desk = await c.member('desk@aura.test', 'Front Desk & Reception')
    await desk.get(`/v1/insurance/claims/${claim.id}`).expect(200)
    await desk.post(`/v1/insurance/agreements/${agreement.id}/end`).send({ confirm: true, version: agreement.version }).expect(403)
    await desk.get('/v1/insurance/claims/export').expect(403)

    const elsewhere = (await c.owner.post('/v1/configuration/branches').send({ name: 'Kondapur', code: 'KDP', addressLine1: 'Hitec City Road', city: 'Hyderabad', state: 'Telangana', pinCode: '500084', facilityType: 'Clinic' }).expect(201)).body.data.id
    await ctx.prisma.roleBranch.updateMany({ where: { role: { name: 'Front Desk & Reception' } }, data: { branchId: elsewhere } })
    await desk.get(`/v1/insurance/claims/${claim.id}`).expect(404)
    expect((await desk.get('/v1/insurance/claims').expect(200)).body.meta.total).toBe(0)
    expect((await desk.get('/v1/insurance/claims/invoices').expect(200)).body.data).toEqual([])

    const rival = await createOwner(ctx, 'owner@rival.test')
    await rival.browser.get(`/v1/insurance/claims/${claim.id}`).set('X-Org-Id', rival.orgId).expect(404)
    await rival.browser.get(`/v1/insurance/policies?patientId=${c.patientId}`).set('X-Org-Id', rival.orgId).expect(404)
  }, SLOW)
})
