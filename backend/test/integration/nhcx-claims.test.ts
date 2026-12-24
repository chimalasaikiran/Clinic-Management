import { createPrivateKey, X509Certificate } from 'node:crypto'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ABDM_FETCH, AbdmFetch, AbdmGateway } from '../../src/modules/abdm/gateway.client'
import { jweDecrypt, jweEncrypt, makeParticipantKeys, protocolHeader, registrationCertificate } from '../../src/modules/nhcx/nhcx.logic'
import { NhcxWorker } from '../../src/modules/nhcx/nhcx.worker'
import { addDays, localDate } from '../../src/modules/scheduling/clinic-time'
import { createOwner, resetState, startApp, stopApp, TestContext } from './helpers'

// A stand-in for NHCX: the ABDM session, the participant registry and the exchange.
type Call = { url: URL; body: Record<string, any> | null }
const nhcx = { calls: [] as Call[], registry: new Map<string, Record<string, unknown>>(), exchange: [] as Array<{ status: number; body: unknown }> }
const fakeFetch: AbdmFetch = async (input, init) => {
  const url = new URL(String(input))
  const body = init?.body ? JSON.parse(String(init.body)) : null
  nhcx.calls.push({ url, body })
  if (url.pathname === '/api/hiecm/gateway/v3/sessions') return new Response(JSON.stringify({ accessToken: 'sandbox-token', expiresIn: 1200 }), { status: 202 })
  if (url.pathname.endsWith('/participant/search')) {
    const found = nhcx.registry.get(body?.participant_code)
    return new Response(JSON.stringify({ participants: found ? [found] : [] }), { status: 200 })
  }
  if (url.pathname.startsWith('/hcx/v1/')) {
    const next = nhcx.exchange.shift() ?? { status: 202, body: { result: { protocol_status: 'request.queued' } } }
    return new Response(JSON.stringify(next.body), { status: next.status })
  }
  return new Response(null, { status: 404 })
}

const ENV = { ABDM_CLIENT_ID: 'SBX_TEST_CLIENT', ABDM_CLIENT_SECRET: 'sandbox-secret', ABDM_SECRET_KEY: Buffer.alloc(32, 3).toString('base64'), ABDM_WORKER: 'false', PUBLIC_API_URL: 'https://api.clinic.test' }
const FACILITY = 'IN2810014366'
const OUR_CODE = '1000004446@hcx'
// The TPA is on NHCX (NHCX's sandbox test payer code); the insurer is not.
const PAYER = '1000003538@hcx'
const payerKeys = makeParticipantKeys('payer')
const payerPrivate = createPrivateKey(payerKeys.privateKeyPem)
const PDF = Buffer.from('%PDF-1.4 test')
const today = () => localDate(new Date(), 'Asia/Kolkata')

let ctx: TestContext
let worker: NhcxWorker

beforeAll(async () => {
  ctx = await startApp([{ provide: ABDM_FETCH, useValue: fakeFetch }], ENV)
  worker = ctx.app.get(NhcxWorker)
})
afterAll(async () => {
  await stopApp(ctx)
})
beforeEach(async () => {
  await resetState(ctx)
  nhcx.calls.length = 0
  nhcx.exchange.length = 0
  nhcx.registry.clear()
  nhcx.registry.set(PAYER, { participant_code: PAYER, status: 'Active', encryption_cert: registrationCertificate(payerKeys.certificatePem) })
  ctx.app.get(AbdmGateway).invalidate()
})

// A clinic on NHCX with an active agreement (Star Health through Medi Assist), a patient's policy and a draft
// cashless claim on an ₹80 consultation and a ₹20 lab test.
async function clinic() {
  const { browser, orgId } = await createOwner(ctx)
  const owner = {
    get: (url: string) => browser.get(url).set('X-Org-Id', orgId),
    post: (url: string) => browser.post(url).set('X-Org-Id', orgId),
    patch: (url: string) => browser.patch(url).set('X-Org-Id', orgId),
    put: (url: string) => browser.put(url).set('X-Org-Id', orgId),
    delete: (url: string) => browser.delete(url).set('X-Org-Id', orgId),
  }
  const branchId = (await owner.get('/v1/branches').expect(200)).body.data[0].id as string
  const patientId = (await owner.post('/v1/patients').send({ title: 'Ms.', fullName: 'Ananya Sharma', mobile: '9845211029', pinCode: '500084', dateOfBirth: '1992-04-18', gender: 'female', homeBranchId: branchId }).expect(201)).body.data.id as string
  const service = async (code: string, category: string, price: number) =>
    (await owner.post('/v1/billing/services').send({ code, name: `${category} service`, category, status: 'active', price, taxTreatment: 'exempt', taxConfig: 'Healthcare services — Exempt', prices: [{ branchId, price: null }] }).expect(201)).body.data.id as string
  const services = [await service('SRV-CON', 'Consultation', 8000), await service('SRV-LAB', 'Diagnostic & Lab', 2000)]
  const invoice = async () => (await owner.post('/v1/billing/invoices').send({ patientId, payer: 'Insurance / TPA', model: 'Consolidated', invoiceDate: today(), dueDate: addDays(today(), 7), items: services.map((serviceId) => ({ serviceId, quantity: 1 })) }).expect(201)).body.data.id as string

  await owner.post('/v1/insurance/partners').send({ name: 'Star Health', type: 'insurer', listed: true }).expect(201)
  const { partners } = (await owner.post('/v1/insurance/partners').send({ name: 'Medi Assist', type: 'tpa', listed: true }).expect(201)).body.data
  const insurerId = partners.find((entry: { type: string }) => entry.type === 'insurer').id as string
  const tpaId = partners.find((entry: { type: string }) => entry.type === 'tpa').id as string
  const draft = (await owner.post('/v1/insurance/agreements').send({ insurerId, tpaId, reference: 'REF-1', startDate: today(), endDate: addDays(today(), 365), branchIds: [branchId], methods: ['cashless', 'reimbursement'], coverage: ['opd', 'diagnostics'] }).expect(201)).body.data
  const agreement = (await owner.post(`/v1/insurance/agreements/${draft.id}/activate`).send({ confirm: true, version: draft.version }).expect(200)).body.data
  const policy = (await owner.post('/v1/insurance/policies').send({ patientId, insurerId, tpaId, policyNumber: 'SBX-POL-0001', memberId: 'MEM-778899', holderName: 'Ananya Sharma', relationship: 'Self', startDate: addDays(today(), -100), expiryDate: addDays(today(), 200), sumInsured: 500000, policyType: 'Individual', cashless: true, reimbursement: true }).expect(201)).body.data
  const claim = async (method = 'cashless') => (await owner.post('/v1/insurance/claims').send({ invoiceId: await invoice(), policyId: policy.id, agreementId: agreement.id, method, treatment: 'Consultation and blood test', requestedAmount: 10000 }).expect(201)).body.data

  // On NHCX: the branch's HFR ID, key and participant code, registered with our certificate.
  await owner.put(`/v1/abdm/facilities/${branchId}`).send({ facilityId: FACILITY, hipEnabled: false, hiuEnabled: true }).expect(200)
  const made = (await owner.post(`/v1/nhcx/branches/${branchId}/key`).send({}).expect(201)).body.data
  await owner.put(`/v1/nhcx/branches/${branchId}/code`).send({ code: OUR_CODE }).expect(200)
  nhcx.registry.set(OUR_CODE, { participant_code: OUR_CODE, status: 'Active', encryption_cert: made.encryptionCert })
  const ourKey = new X509Certificate(Buffer.from(made.encryptionCert, 'base64').toString('utf8')).publicKey
  const payerOnNhcx = () => owner.put(`/v1/nhcx/partners/${tpaId}/code`).send({ code: PAYER }).expect(200)
  return { owner, orgId, branchId, patientId, policy, claim, ourKey, payerOnNhcx }
}
type Clinic = Awaited<ReturnType<typeof clinic>>

// What the exchange received last on an action, decrypted as the payer reads it.
function sentTo(action: string) {
  const call = nhcx.calls.filter((entry) => entry.url.pathname === `/hcx/v1/${action}`).at(-1)
  if (!call) throw new Error(`Nothing was sent to ${action}`)
  const opened = jweDecrypt(call.body!.payload, payerPrivate)
  return { header: opened.header, bundle: JSON.parse(opened.plaintext) }
}
const resourceIn = (bundle: { entry: Array<{ resource: Record<string, any> }> }, type: string) => bundle.entry.find((entry) => entry.resource.resourceType === type)?.resource

// The payer's answer, delivered by the exchange to our endpoint, then acted on by the worker.
async function answer(c: Clinic, action: string, correlationId: string, workflowId: string, resource: Record<string, unknown>) {
  const header = protocolHeader({ sender: PAYER, recipient: OUR_CODE, status: 'response.complete', correlationId, workflowId })
  const payload = { resourceType: 'Bundle', type: 'collection', entry: [{ resource }] }
  await request(ctx.app.getHttpServer()).post(`/nhcx/v1/${action}`).send({ payload: jweEncrypt(header, JSON.stringify(payload), c.ourKey) }).expect(202)
  await worker.runOnce()
}
const lastMessage = (claimId: string, action: string) => ctx.prisma.nhcxMessage.findFirstOrThrow({ where: { claimId, action }, orderBy: { createdAt: 'desc' } })
const benefit = (value: number) => [{ category: { coding: [{ code: 'benefit' }] }, amount: { value, currency: 'INR' } }]
const SLOW = 180_000

describe('eligibility through NHCX', () => {
  it('asks the payer and records its answer without verifying the policy', async () => {
    const c = await clinic()
    expect((await c.owner.post(`/v1/nhcx/policies/${c.policy.id}/eligibility`).send({}).expect(422)).body.error.code).toBe('PAYER_NOT_ON_NHCX')
    await c.payerOnNhcx()
    expect((await c.owner.post(`/v1/nhcx/policies/${c.policy.id}/eligibility`).send({}).expect(201)).body.data).toMatchObject({ nhcxEligibility: 'sent', recipientCode: PAYER })
    expect((await c.owner.post(`/v1/nhcx/policies/${c.policy.id}/eligibility`).send({}).expect(409)).body.error.code).toBe('NHCX_WAITING')
    await worker.runOnce()

    const { header, bundle } = sentTo('coverageeligibility/check')
    expect(header).toMatchObject({ 'x-hcx-sender_code': OUR_CODE, 'x-hcx-recipient_code': PAYER, 'x-hcx-status': 'request.initiated' })
    expect(resourceIn(bundle, 'Coverage')).toMatchObject({ subscriberId: 'MEM-778899', identifier: [{ value: 'SBX-POL-0001' }] })
    expect(resourceIn(bundle, 'CoverageEligibilityRequest')).toMatchObject({ purpose: ['validation', 'benefits'] })

    const sent = await ctx.prisma.nhcxMessage.findFirstOrThrow({ where: { policyId: c.policy.id, action: 'coverageeligibility/check' } })
    await answer(c, 'coverageeligibility/on_check', sent.correlationId, '', { resourceType: 'CoverageEligibilityResponse', outcome: 'complete', insurance: [{ inforce: true, item: [{ benefit: [{ allowedMoney: { value: 42000 } }] }] }] })
    expect((await c.owner.get(`/v1/nhcx/policies/${c.policy.id}`).expect(200)).body.data).toMatchObject({ nhcxEligibility: 'answered', nhcxInforce: true, nhcxBalance: 42000, nhcxCheckedAt: expect.any(String) })
    expect((await ctx.prisma.patientInsurancePolicy.findUniqueOrThrow({ where: { id: c.policy.id } })).verification).toBe('pending')
  }, SLOW)
})

describe('pre-authorisation and claims through NHCX', () => {
  it('follows the insurer from pre-auth to approval; staff only record the settlement', async () => {
    const c = await clinic()
    await c.payerOnNhcx()
    const claim = await c.claim()
    await c.owner.post(`/v1/insurance/claims/${claim.id}/documents?kind=invoice`).set('Content-Type', 'application/pdf').set('X-File-Name', 'invoice.pdf').send(PDF).expect(201)

    expect((await c.owner.post(`/v1/nhcx/claims/${claim.id}/preauth`).expect(201)).body.data).toMatchObject({ status: 'draft', nhcxPreauth: 'sent' })
    // While the insurer has it, the claim is not edited, discarded or sent again.
    const current = (await c.owner.get(`/v1/insurance/claims/${claim.id}`).expect(200)).body.data
    expect(current).toMatchObject({ nhcxPreauth: 'sent', status: 'draft' })
    expect((await c.owner.patch(`/v1/insurance/claims/${claim.id}`).send({ policyId: c.policy.id, agreementId: current.agreementId, method: 'cashless', treatment: 'Changed', requestedAmount: 9000, practitionerId: null, version: current.version }).expect(409)).body.error.code).toBe('NHCX_CLAIM')
    expect((await c.owner.delete(`/v1/insurance/claims/${claim.id}`).expect(409)).body.error.code).toBe('NHCX_CLAIM')
    expect((await c.owner.post(`/v1/nhcx/claims/${claim.id}/submit`).expect(409)).body.error.code).toBe('NHCX_WAITING')
    await worker.runOnce()
    const preauth = sentTo('preauth/submit')
    expect(preauth.header['x-hcx-workflow_id']).toBe('12')
    expect(resourceIn(preauth.bundle, 'Claim')).toMatchObject({ use: 'preauthorization', total: { value: 10000, currency: 'INR' } })

    const preauthMessage = await lastMessage(claim.id, 'preauth/submit')
    await answer(c, 'preauth/on_submit', preauthMessage.correlationId, '21', { resourceType: 'ClaimResponse', outcome: 'complete', preAuthRef: 'PA-2026-001', total: benefit(9000) })
    expect((await c.owner.get(`/v1/nhcx/claims/${claim.id}`).expect(200)).body.data).toMatchObject({ status: 'draft', nhcxPreauth: 'approved', nhcxPreauthAmount: 9000, nhcxPreauthRef: 'PA-2026-001' })

    expect((await c.owner.post(`/v1/nhcx/claims/${claim.id}/submit`).expect(201)).body.data).toMatchObject({ status: 'draft', nhcxClaim: 'sent' })
    const sentClaim = (await c.owner.get(`/v1/insurance/claims/${claim.id}`).expect(200)).body.data
    expect((await c.owner.post(`/v1/insurance/claims/${claim.id}/status`).send({ to: 'submitted', insurerReference: 'X', version: sentClaim.version }).expect(409)).body.error.code).toBe('NHCX_CLAIM')
    await worker.runOnce()
    const submitted = sentTo('claim/submit')
    expect(submitted.header['x-hcx-workflow_id']).toBe('15')
    const sentResource = resourceIn(submitted.bundle, 'Claim')!
    expect(sentResource).toMatchObject({ use: 'claim', insurance: [{ preAuthRef: ['PA-2026-001'] }] })
    expect(sentResource.item).toHaveLength(2)
    expect(sentResource.supportingInfo.find((info: Record<string, any>) => info.valueAttachment)?.valueAttachment).toMatchObject({ contentType: 'application/pdf', title: 'invoice.pdf', data: PDF.toString('base64') })

    const claimMessage = await lastMessage(claim.id, 'claim/submit')
    await answer(c, 'claim/on_submit', claimMessage.correlationId, '25', { resourceType: 'ClaimResponse', outcome: 'queued', identifier: [{ value: 'INS-555' }] })
    expect((await c.owner.get(`/v1/insurance/claims/${claim.id}`).expect(200)).body.data).toMatchObject({ status: 'submitted', insurerReference: 'INS-555', submittedOn: today(), nhcxClaim: 'acknowledged' })

    await answer(c, 'claim/on_submit', claimMessage.correlationId, '26', { resourceType: 'ClaimResponse', outcome: 'complete', total: benefit(9000) })
    const approved = (await c.owner.get(`/v1/insurance/claims/${claim.id}`).expect(200)).body.data
    expect(approved).toMatchObject({ status: 'approved', approvedAmount: 9000, decidedOn: today(), nhcxClaim: 'approved' })
    expect(approved.history.slice(0, 2)).toEqual([
      expect.objectContaining({ fromStatus: 'submitted', toStatus: 'approved', changedBy: 'Insurer (NHCX)' }),
      expect.objectContaining({ fromStatus: 'draft', toStatus: 'submitted', changedBy: 'Insurer (NHCX)' }),
    ])
    // A late acknowledgement changes nothing.
    await answer(c, 'claim/on_submit', claimMessage.correlationId, '25', { resourceType: 'ClaimResponse', outcome: 'queued' })
    const latest = (await c.owner.get(`/v1/insurance/claims/${claim.id}`).expect(200)).body.data
    expect(latest.status).toBe('approved')

    // Settlement stays a manual record; it never posts a payment.
    await c.owner.post(`/v1/insurance/claims/${claim.id}/status`).send({ to: 'settled', settledAmount: 9000, settledOn: today(), settlementReference: 'UTR123456', remarks: '', version: latest.version }).expect(200)
    expect(await ctx.prisma.payment.count({ where: { orgId: c.orgId } })).toBe(0)
  }, SLOW)

  it('marks a refused message so the claim can be sent again, and follows a query and a rejection', async () => {
    const c = await clinic()
    await c.payerOnNhcx()
    const claim = await c.claim()
    nhcx.exchange.push({ status: 400, body: { error: { code: 'NHCX-1005', message: 'Header missing' } } })
    await c.owner.post(`/v1/nhcx/claims/${claim.id}/submit`).expect(201)
    await worker.runOnce()
    expect((await c.owner.get(`/v1/nhcx/claims/${claim.id}`).expect(200)).body.data).toMatchObject({ status: 'draft', nhcxClaim: 'failed', nhcxClaimNote: 'NHCX-1005: Header missing' })
    const failed = await lastMessage(claim.id, 'claim/submit')
    expect((await c.owner.post(`/v1/nhcx/messages/${failed.id}/retry`).expect(409)).body.error.code).toBe('RESEND_FROM_CLAIM')

    await c.owner.post(`/v1/nhcx/claims/${claim.id}/submit`).expect(201)
    await worker.runOnce()
    const resent = await lastMessage(claim.id, 'claim/submit')
    expect(resent.correlationId).not.toBe(failed.correlationId)

    // An answer that does not say clearly what was decided moves nothing.
    await answer(c, 'claim/on_submit', resent.correlationId, '', { resourceType: 'ClaimResponse', outcome: 'complete' })
    expect((await c.owner.get(`/v1/insurance/claims/${claim.id}`).expect(200)).body.data.status).toBe('draft')
    expect(await ctx.prisma.nhcxMessage.findFirst({ where: { claimId: claim.id, action: 'claim/on_submit' }, orderBy: { createdAt: 'desc' } })).toMatchObject({ status: 'failed', errorCode: 'UNCLEAR_ANSWER' })

    // A query without an acknowledgement first: the claim was submitted all the same.
    await answer(c, 'claim/on_submit', resent.correlationId, '27', { resourceType: 'ClaimResponse', outcome: 'partial', processNote: [{ text: 'Send the lab report' }] })
    expect((await c.owner.get(`/v1/insurance/claims/${claim.id}`).expect(200)).body.data).toMatchObject({ status: 'query', queryDetails: 'Send the lab report', nhcxClaim: 'query' })
    await answer(c, 'claim/on_submit', resent.correlationId, '291', { resourceType: 'ClaimResponse', outcome: 'complete', disposition: 'Not covered under the policy' })
    expect((await c.owner.get(`/v1/insurance/claims/${claim.id}`).expect(200)).body.data).toMatchObject({ status: 'rejected', rejectionReason: 'Not covered under the policy', nhcxClaim: 'rejected' })
    const audit = await ctx.prisma.auditLog.findMany({ where: { entityId: claim.id, action: { in: ['insurance.claim_submitted', 'insurance.claim_query', 'insurance.claim_rejected'] } }, select: { action: true, actorUserId: true } })
    expect(audit).toHaveLength(3)
    expect(audit.every((entry) => entry.actorUserId === null)).toBe(true)
  }, SLOW)

  it('sends only cashless claims, and only to a payer on NHCX', async () => {
    const c = await clinic()
    const claim = await c.claim()
    expect((await c.owner.post(`/v1/nhcx/claims/${claim.id}/submit`).expect(422)).body.error.code).toBe('PAYER_NOT_ON_NHCX')
    await c.payerOnNhcx()
    await c.owner.delete(`/v1/insurance/claims/${claim.id}`).expect(204)
    const reimbursement = await c.claim('reimbursement')
    expect((await c.owner.post(`/v1/nhcx/claims/${reimbursement.id}/submit`).expect(422)).body.error.code).toBe('CASHLESS_ONLY')
    expect((await c.owner.post(`/v1/nhcx/claims/${reimbursement.id}/preauth`).expect(422)).body.error.code).toBe('CASHLESS_ONLY')
    expect(nhcx.calls.filter((call) => call.url.pathname.startsWith('/hcx/'))).toHaveLength(0)
  }, SLOW)
})

// A message the payer starts itself (a question or a payment notice), delivered to our endpoint and acted on.
async function insurerSends(c: Clinic, action: string, workflowId: string, entry: Array<{ fullUrl: string; resource: Record<string, unknown> }>) {
  const header = protocolHeader({ sender: PAYER, recipient: OUR_CODE, status: 'request.initiated', workflowId })
  const payload = { resourceType: 'Bundle', type: 'collection', entry }
  await request(ctx.app.getHttpServer()).post(`/nhcx/v1/${action}`).send({ payload: jweEncrypt(header, JSON.stringify(payload), c.ourKey) }).expect(202)
  await worker.runOnce()
  return header['x-hcx-correlation_id']
}

// A claim sent through NHCX that the insurer has acknowledged as INS-555, and, when asked, approved at ₹9,000.
async function sentClaim(c: Clinic, approve: boolean) {
  await c.payerOnNhcx()
  const claim = await c.claim()
  await c.owner.post(`/v1/nhcx/claims/${claim.id}/submit`).expect(201)
  await worker.runOnce()
  const sent = await lastMessage(claim.id, 'claim/submit')
  await answer(c, 'claim/on_submit', sent.correlationId, '25', { resourceType: 'ClaimResponse', outcome: 'queued', identifier: [{ value: 'INS-555' }] })
  if (approve) await answer(c, 'claim/on_submit', sent.correlationId, '26', { resourceType: 'ClaimResponse', outcome: 'complete', total: benefit(9000) })
  return claim.id as string
}

const paymentNotice = (claimNumber: string, paid: number, workflowUtr = 'UTR0000123') => [
  { fullUrl: 'urn:uuid:notice-1', resource: { resourceType: 'PaymentNotice', status: 'active', amount: { value: paid, currency: 'INR' }, request: { identifier: { value: claimNumber } } } },
  {
    fullUrl: 'urn:uuid:recon-1',
    resource: {
      resourceType: 'PaymentReconciliation',
      paymentDate: today(),
      paymentAmount: { value: paid, currency: 'INR' },
      paymentIdentifier: { value: workflowUtr },
      detail: [{ type: { text: 'Co-payment' }, amount: { value: 500, currency: 'INR' } }],
    },
  },
]

describe('insurer questions and payment notices through NHCX', () => {
  it('puts the claim in query and sends the answer with the claim’s documents', async () => {
    const c = await clinic()
    const claimId = await sentClaim(c, false)
    const upload = await c.owner.post(`/v1/insurance/claims/${claimId}/documents?kind=invoice`).set('Content-Type', 'application/pdf').set('X-File-Name', 'invoice.pdf').send(PDF).expect(201)
    const documentId = (upload.body.data.documents ?? [upload.body.data]).find((document: { fileName: string }) => document.fileName === 'invoice.pdf').id as string

    const correlationId = await insurerSends(c, 'communication/request', '', [
      { fullUrl: 'urn:uuid:ask-1', resource: { resourceType: 'CommunicationRequest', status: 'active', about: [{ identifier: { value: 'INS-555' } }], payload: [{ contentString: 'Please send the final bill.' }] } },
    ])
    expect((await c.owner.get(`/v1/insurance/claims/${claimId}`).expect(200)).body.data).toMatchObject({ status: 'query', queryDetails: 'Please send the final bill.', nhcxClaim: 'query' })
    const [question] = (await c.owner.get('/v1/nhcx/questions?status=open').expect(200)).body.data
    expect(question).toMatchObject({ claimId, question: 'Please send the final bill.', status: 'open', claim: { status: 'query' } })
    expect((await c.owner.get(`/v1/nhcx/claims/${claimId}`).expect(200)).body.data.questions).toHaveLength(1)

    // Only the claim's own documents go with the answer.
    expect((await c.owner.post(`/v1/nhcx/questions/${question.id}/reply`).send({ reply: 'Attached.', documentIds: ['00000000-0000-4000-8000-000000000000'] }).expect(422)).body.error.code).toBe('DOCUMENT_UNKNOWN')
    expect((await c.owner.post(`/v1/nhcx/questions/${question.id}/reply`).send({ reply: 'Attached.', documentIds: [documentId] }).expect(201)).body.data).toMatchObject({ status: 'sent', reply: 'Attached.', replyDocumentIds: [documentId] })
    expect((await c.owner.post(`/v1/nhcx/questions/${question.id}/reply`).send({ reply: 'Again.' }).expect(409)).body.error.code).toBe('ALREADY_ANSWERED')
    await worker.runOnce()
    const sent = sentTo('communication/on_request')
    expect(sent.header).toMatchObject({ 'x-hcx-correlation_id': correlationId, 'x-hcx-recipient_code': PAYER, 'x-hcx-status': 'response.complete' })
    const communication = resourceIn(sent.bundle, 'Communication')!
    expect(communication.basedOn).toEqual([{ reference: 'urn:uuid:ask-1' }])
    expect(communication.payload).toEqual([{ contentString: 'Attached.' }, { contentAttachment: { contentType: 'application/pdf', title: 'invoice.pdf', data: PDF.toString('base64') } }])
  }, SLOW)

  it('marks an answer the exchange refused so staff can send it again', async () => {
    const c = await clinic()
    await sentClaim(c, false)
    await insurerSends(c, 'communication/request', '', [{ fullUrl: 'urn:uuid:ask-2', resource: { resourceType: 'CommunicationRequest', about: [{ identifier: { value: 'INS-555' } }], payload: [{ contentString: 'Which doctor?' }] } }])
    const [question] = (await c.owner.get('/v1/nhcx/questions').expect(200)).body.data
    await c.owner.post(`/v1/nhcx/questions/${question.id}/reply`).send({ reply: 'Dr. Verma.' }).expect(201)
    nhcx.exchange.push({ status: 400, body: { error: { code: 'NHCX-1005', message: 'Header missing' } } })
    await worker.runOnce()
    expect((await c.owner.get('/v1/nhcx/questions?status=failed').expect(200)).body.data[0]).toMatchObject({ id: question.id, errorMessage: 'NHCX-1005: Header missing' })
    expect((await c.owner.post(`/v1/nhcx/questions/${question.id}/reply`).send({ reply: 'Dr. Verma.' }).expect(201)).body.data.status).toBe('sent')
  }, SLOW)

  it('records a settlement from a payment notice, acknowledges it, and posts no payment', async () => {
    const c = await clinic()
    const claimId = await sentClaim(c, true)
    // Approved by the insurer: staff may only record the settlement, and the totals count it as confirmed through NHCX.
    expect((await c.owner.get(`/v1/insurance/claims/${claimId}`).expect(200)).body.data.nextStatuses).toEqual(['settled'])
    await c.claim()
    const summary = (await c.owner.get('/v1/insurance/claims/summary').expect(200)).body.data
    expect(summary.counts).toMatchObject({ total: 2, draft: 1, approved: 1 })
    expect(summary.nhcx.counts).toMatchObject({ total: 1, draft: 0, approved: 1 })
    const correlationId = await insurerSends(c, 'paymentnotice/request', '33', paymentNotice('INS-555', 8500))
    const settled = (await c.owner.get(`/v1/insurance/claims/${claimId}`).expect(200)).body.data
    expect(settled).toMatchObject({ status: 'settled', settledAmount: 8500, settledOn: today(), settlementReference: 'UTR0000123' })
    expect(settled.history[0]).toMatchObject({ fromStatus: 'approved', toStatus: 'settled', changedBy: 'Insurer (NHCX)' })
    expect(settled.history[0].remarks).toContain('Co-payment')
    expect(await ctx.prisma.payment.count({ where: { orgId: c.orgId } })).toBe(0)
    expect((await c.owner.get(`/v1/nhcx/payment-notices?claimId=${claimId}`).expect(200)).body.data[0]).toMatchObject({ stage: 'settled', outcome: 'settled', paymentAmount: 8500, utr: 'UTR0000123', deductions: [{ type: 'Co-payment', amount: 500 }] })

    await worker.runOnce()
    const ack = sentTo('paymentnotice/on_request')
    expect(ack.header).toMatchObject({ 'x-hcx-correlation_id': correlationId, 'x-hcx-workflow_id': '33', 'x-hcx-recipient_code': PAYER })
    expect(resourceIn(ack.bundle, 'Task')!.output).toEqual([{ type: { text: 'paymentack' }, valueBoolean: true }, { type: { text: 'claimNumber' }, valueString: 'INS-555' }])

    // The same notice again is stored once and changes nothing.
    await insurerSends(c, 'paymentnotice/request', '33', paymentNotice('INS-555', 8500, 'UTR0000999'))
    expect((await c.owner.get(`/v1/insurance/claims/${claimId}`).expect(200)).body.data.settlementReference).toBe('UTR0000123')
  }, SLOW)

  it('keeps notices it cannot apply for staff, and acknowledges them all', async () => {
    const c = await clinic()
    const claimId = await sentClaim(c, false)
    // Not approved yet: the notice is kept, the claim is unchanged.
    await insurerSends(c, 'paymentnotice/request', '33', paymentNotice('INS-555', 8500))
    // More than approved is never recorded as the settlement.
    await ctx.prisma.insuranceClaim.update({ where: { id: claimId }, data: { status: 'approved', approvedAmount: 8000, decidedOn: new Date(`${today()}T00:00:00Z`) } })
    await insurerSends(c, 'paymentnotice/request', '33', paymentNotice('INS-555', 8500, 'UTR0000456'))
    // A claim number the clinic never sent.
    await insurerSends(c, 'paymentnotice/request', '31', paymentNotice('INS-000', 100, 'UTR0000789'))

    expect((await c.owner.get(`/v1/insurance/claims/${claimId}`).expect(200)).body.data.status).toBe('approved')
    const notices = (await c.owner.get('/v1/nhcx/payment-notices').expect(200)).body.data
    expect(notices.map((notice: { outcome: string; claimId: string | null }) => [notice.outcome, notice.claimId])).toEqual([['unmatched', null], ['not_settled', claimId], ['not_settled', claimId]])
    await worker.runOnce()
    expect(nhcx.calls.filter((call) => call.url.pathname === '/hcx/v1/paymentnotice/on_request')).toHaveLength(3)
    expect(await ctx.prisma.payment.count({ where: { orgId: c.orgId } })).toBe(0)
  }, SLOW)
})
