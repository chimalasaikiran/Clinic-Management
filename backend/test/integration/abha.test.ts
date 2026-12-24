import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AbdmWorker } from '../../src/modules/abdm/abdm.worker'
import { ABDM_FETCH, AbdmFetch, AbdmGateway } from '../../src/modules/abdm/gateway.client'
import { RESEND_LIMIT_MESSAGE } from '../../src/modules/abha/abha.logic'
import { Browser, createOwner, PASSWORD, phoneProof, resetState, signIn, startApp, stopApp, TestContext } from './helpers'

// A stand-in for the ABDM sandbox: the gateway session, the ABHA service's public certificate (a real RSA key, so the
// test can decrypt what Clinic OS sends) and scripted answers for every other path. Every call is recorded.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const certificate = { publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), encryptionAlgorithm: 'RSA/ECB/OAEPWithSHA-1AndMGF1Padding' }
const decrypt = (value: unknown) => privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, Buffer.from(String(value), 'base64')).toString()

type Call = { host: string; path: string; method: string; headers: Record<string, string>; body: Record<string, any> | null }
const abdm = {
  script: {} as Record<string, Array<{ status: number; body?: unknown }>>,
  calls: [] as Call[],
}
const fakeFetch: AbdmFetch = async (input, init) => {
  const url = new URL(String(input))
  abdm.calls.push({ host: url.host, path: url.pathname, method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null })
  if (url.pathname === '/api/hiecm/gateway/v3/sessions') return new Response(JSON.stringify({ accessToken: 'sandbox-token', expiresIn: 1200 }), { status: 202 })
  if (url.pathname === '/abha/api/v3/profile/public/certificate') return new Response(JSON.stringify(certificate), { status: 200 })
  const next = abdm.script[url.pathname]?.shift()
  if (!next) return new Response(null, { status: 500 })
  return new Response(next.body === undefined ? null : JSON.stringify(next.body), { status: next.status })
}
const answer = (path: string, ...replies: Array<{ status: number; body?: unknown }>) => {
  abdm.script[path] = [...(abdm.script[path] ?? []), ...replies]
}
const callsTo = (path: string) => abdm.calls.filter((call) => call.path === path)

const ABDM_ENV = { ABDM_CLIENT_ID: 'SBX_TEST_CLIENT', ABDM_CLIENT_SECRET: 'sandbox-secret', ABDM_SECRET_KEY: Buffer.alloc(32, 5).toString('base64'), ABDM_WORKER: 'false' }
const FACILITY = 'IN2810014366'
// Sandbox test identity values only: never a real person.
const AADHAAR = '999941057058'
const ABHA = '91-1234-5678-9012'
const PROFILE = { ABHANumber: ABHA, preferredAbhaAddress: 'ravi.kumar1990@sbx', name: 'Ravi Kumar', gender: 'M', yearOfBirth: '1990', monthOfBirth: '3', dayOfBirth: '7', mobile: '9876543210', pincode: '500081', stateName: 'TELANGANA', districtName: 'Hyderabad', address: 'Plot 4, Madhapur', kycVerified: true }
const ENROL_PROFILE = { firstName: 'Ravi', lastName: 'Kumar', dob: '07-03-1990', gender: 'M', mobile: '9876543210', phrAddress: [], ABHANumber: ABHA, pinCode: '500081', stateName: 'TELANGANA', districtName: 'Hyderabad', address: 'Plot 4, Madhapur' }
const CONSENT = { agreedToTerms: true, declarations: { aadhaar: true, other_document: false, linking: true, sharing: true, anonymisation: true }, workerConfirmed: true, beneficiaryConfirmed: true, beneficiaryName: 'Ravi Kumar' }

let ctx: TestContext
let worker: AbdmWorker

beforeAll(async () => {
  ctx = await startApp([{ provide: ABDM_FETCH, useValue: fakeFetch }], ABDM_ENV)
  worker = ctx.app.get(AbdmWorker)
})
afterAll(async () => {
  await stopApp(ctx)
})
beforeEach(async () => {
  await resetState(ctx)
  abdm.script = {}
  abdm.calls.length = 0
  ctx.app.get(AbdmGateway).invalidate()
})

async function clinic(email?: string) {
  const { browser, orgId } = await createOwner(ctx, email)
  const as = (b: Browser) => ({
    get: (url: string) => b.get(url).set('X-Org-Id', orgId),
    post: (url: string) => b.post(url).set('X-Org-Id', orgId),
    put: (url: string) => b.put(url).set('X-Org-Id', orgId),
    patch: (url: string) => b.patch(url).set('X-Org-Id', orgId),
  })
  const owner = as(browser)
  const branchId = (await owner.get('/v1/branches').expect(200)).body.data[0].id as string
  return { owner, orgId, branchId, as }
}

const patientBody = (branchId: string, overrides: Record<string, unknown> = {}) => ({ title: 'Mr.', fullName: 'Ravi Kumar', mobile: '9876543210', pinCode: '500081', dateOfBirth: '1990-03-07', gender: 'male', homeBranchId: branchId, ...overrides })

// Runs an Aadhaar-OTP creation to the verified step, with the Aadhaar-linked mobile as the communication mobile.
async function createdAbha(c: Awaited<ReturnType<typeof clinic>>, options: { isNew?: boolean } = {}) {
  answer('/abha/api/v3/enrollment/request/otp', { status: 200, body: { txnId: 'enrol-1', message: 'OTP sent to Aadhaar registered mobile number ending with ******3210' } })
  const flow = (await c.owner.post('/v1/abha/flows').send({ kind: 'create_aadhaar', aadhaar: AADHAAR, consent: CONSENT }).expect(201)).body.data
  answer('/abha/api/v3/enrollment/enrol/byAadhaar', { status: 200, body: { message: options.isNew === false ? 'This account already exist' : 'Account created successfully', txnId: 'enrol-1', isNew: options.isNew ?? true, tokens: { token: 'x-token-1', expiresIn: 1800, refreshToken: 'r-token' }, ABHAProfile: ENROL_PROFILE } })
  await c.owner.post(`/v1/abha/flows/${flow.id}/verify`).send({ otp: '123456', mobile: '9876543210' }).expect(200)
  answer('/abha/api/v3/enrollment/enrol/abha-address', { status: 200, body: { txnId: 'enrol-1', healthIdNumber: ABHA, preferredAbhaAddress: 'ravi.kumar1990@sbx' } })
  answer('/abha/api/v3/profile/account', { status: 200, body: PROFILE })
  const verified = (await c.owner.post(`/v1/abha/flows/${flow.id}/address`).send({ abhaAddress: 'ravi.kumar1990' }).expect(200)).body.data
  expect(verified.step).toBe('verified')
  return verified
}

describe('creating an ABHA by Aadhaar OTP', () => {
  it('records the consent before the Aadhaar number leaves, and never sends or keeps it in plain text', async () => {
    const c = await clinic()
    await c.owner.post('/v1/abha/flows').send({ kind: 'create_aadhaar', aadhaar: AADHAAR }).expect(422).expect((res) => expect(res.body.error.code).toBe('CONSENT_REQUIRED'))
    await c.owner.post('/v1/abha/flows').send({ kind: 'create_aadhaar', aadhaar: '99994105705', consent: CONSENT }).expect(422).expect((res) => expect(res.body.error.message).toBe('Aadhaar Number is not valid'))
    await c.owner.post('/v1/abha/flows').send({ kind: 'create_aadhaar', aadhaar: AADHAAR, consent: { ...CONSENT, workerConfirmed: false } }).expect(422)
    expect(abdm.calls.filter((call) => call.path.startsWith('/abha/api/v3/enrollment'))).toHaveLength(0)

    answer('/abha/api/v3/enrollment/request/otp', { status: 200, body: { txnId: 'enrol-1', message: 'OTP sent to Aadhaar registered mobile number ending with ******3210' } })
    const flow = (await c.owner.post('/v1/abha/flows').send({ kind: 'create_aadhaar', aadhaar: AADHAAR, consent: CONSENT }).expect(201)).body.data
    expect(flow).toMatchObject({ step: 'otp_sent', maskedMobile: '******3210', otp: { sends: 1, resendsLeft: 2 } })
    const [sent] = callsTo('/abha/api/v3/enrollment/request/otp')
    expect(sent!.host).toBe('abhasbx.abdm.gov.in')
    expect(sent!.headers['X-CM-ID']).toBeUndefined()
    expect(sent!.body).toMatchObject({ scope: ['abha-enrol'], loginHint: 'aadhaar', otpSystem: 'aadhaar' })
    expect(sent!.body!.loginId).not.toContain(AADHAAR)
    expect(decrypt(sent!.body!.loginId)).toBe(AADHAAR)

    // Resend waits 60 seconds after a send.
    await c.owner.post(`/v1/abha/flows/${flow.id}/resend`).expect(429).expect((res) => expect(res.body.error.code).toBe('OTP_RESEND_WAIT'))

    // A wrong OTP shows ABDM's message as it came and keeps the transaction; the right one then succeeds.
    answer('/abha/api/v3/enrollment/enrol/byAadhaar',
      { status: 422, body: { code: 'ABDM-1204', message: 'UIDAI Error code : 400 : Invalid Aadhaar OTP value.' } },
      { status: 200, body: { message: 'Account created successfully', txnId: 'enrol-1', isNew: true, tokens: { token: 'x-token-1', expiresIn: 1800 }, ABHAProfile: ENROL_PROFILE } })
    await c.owner.post(`/v1/abha/flows/${flow.id}/verify`).send({ otp: '111111', mobile: '9876543210' }).expect(422).expect((res) => expect(res.body.error.message).toBe('UIDAI Error code : 400 : Invalid Aadhaar OTP value.'))
    const created = (await c.owner.post(`/v1/abha/flows/${flow.id}/verify`).send({ otp: '123456', mobile: '9876543210' }).expect(200)).body.data
    const verifies = callsTo('/abha/api/v3/enrollment/enrol/byAadhaar')
    expect(verifies.map((call) => call.body!.authData.otp.txnId)).toEqual(['enrol-1', 'enrol-1'])
    expect(verifies[1]!.body!.consent).toEqual({ code: 'abha-enrollment', version: '1.4' })
    expect(decrypt(verifies[1]!.body!.authData.otp.otpValue)).toBe('123456')
    // The Aadhaar-linked mobile needs no second OTP.
    expect(created).toMatchObject({ step: 'address', isNew: true, profile: { abhaNumber: ABHA, name: 'Ravi Kumar' } })

    answer('/abha/api/v3/enrollment/enrol/suggestion', { status: 200, body: { txnId: 'enrol-1', abhaAddressList: ['ravi.kumar1990', 'ravikumar.91', 'kumar.ravi07'] } })
    expect((await c.owner.get(`/v1/abha/flows/${flow.id}/address-suggestions`).expect(200)).body.data.suggestions).toHaveLength(3)
    expect(callsTo('/abha/api/v3/enrollment/enrol/suggestion')[0]!.headers.TRANSACTION_ID).toBe('enrol-1')
    await c.owner.post(`/v1/abha/flows/${flow.id}/address`).send({ abhaAddress: '9ravikumar' }).expect(422)
    answer('/abha/api/v3/enrollment/enrol/abha-address', { status: 200, body: { txnId: 'enrol-1', healthIdNumber: ABHA, preferredAbhaAddress: 'ravi.kumar1990@sbx' } })
    answer('/abha/api/v3/profile/account', { status: 200, body: PROFILE })
    const verified = (await c.owner.post(`/v1/abha/flows/${flow.id}/address`).send({ abhaAddress: 'ravi.kumar1990' }).expect(200)).body.data
    expect(verified).toMatchObject({ step: 'verified', profile: { abhaAddress: 'ravi.kumar1990@sbx', dateOfBirth: '1990-03-07' } })
    expect(callsTo('/abha/api/v3/profile/account')[0]!.headers['X-token']).toBe('Bearer x-token-1')

    // Name, date of birth and gender come from the ABHA, whatever the form sends.
    const patient = (await c.owner.post(`/v1/abha/flows/${flow.id}/register`).send(patientBody(c.branchId, { fullName: 'Someone Else', dateOfBirth: '2001-01-01', gender: 'female' })).expect(201)).body.data
    expect(patient).toMatchObject({ fullName: 'Ravi Kumar', dateOfBirth: '1990-03-07', gender: 'male', abhaNumber: ABHA })
    const abha = (await c.owner.get(`/v1/abha/patients/${patient.id}`).expect(200)).body.data
    expect(abha.current).toMatchObject({ abhaNumber: ABHA, abhaAddress: 'ravi.kumar1990@sbx', source: 'created' })
    expect(abha.consents).toEqual([expect.objectContaining({ code: 'abha-enrollment', termsVersion: '1.4', beneficiaryName: 'Ravi Kumar' })])

    // Nothing stored anywhere holds the Aadhaar number.
    const tables = await ctx.prisma.$queryRaw<Array<{ hit: boolean }>>`
      select exists (select 1 from audit_log where details::text like ${'%' + AADHAAR + '%'})
          or exists (select 1 from abha_enrolment_consents where declarations::text like ${'%' + AADHAAR + '%'})
          or exists (select 1 from abdm_transactions where coalesce(error_message, '') like ${'%' + AADHAAR + '%'}) as hit`
    expect(tables[0]!.hit).toBe(false)
  })

  it('carries on with the existing account when the Aadhaar already holds an ABHA, and never makes a second record for it', async () => {
    const c = await clinic()
    const first = await createdAbha(c, { isNew: false })
    expect(first.isNew).toBe(false)
    const patient = (await c.owner.post(`/v1/abha/flows/${first.id}/register`).send(patientBody(c.branchId)).expect(201)).body.data

    const again = await createdAbha(c, { isNew: false })
    expect(again.linkedTo).toMatchObject({ id: patient.id, mrn: patient.mrn })
    await c.owner.post(`/v1/abha/flows/${again.id}/register`).send(patientBody(c.branchId, { mobile: '9000000001' })).expect(409)
      .expect((res) => expect(res.body.error).toMatchObject({ code: 'ABHA_ALREADY_LINKED', message: 'This ABHA profile is already linked to HMIS Beneficiary ID.' }))
    // Typing the same number on a new record by hand is refused too.
    await c.owner.post('/v1/patients').send(patientBody(c.branchId, { mobile: '9000000002', abhaNumber: '91123456789012', confirmedNotDuplicate: true })).expect(409)
      .expect((res) => expect(res.body.error.code).toBe('ABHA_ALREADY_LINKED'))
    expect(await ctx.prisma.patient.count({ where: { abhaNumber: ABHA } })).toBe(1)
  })

  it('verifies a communication mobile that is not the Aadhaar-linked one by its own OTP', async () => {
    const c = await clinic()
    answer('/abha/api/v3/enrollment/request/otp',
      { status: 200, body: { txnId: 'enrol-2', message: 'OTP sent to Aadhaar registered mobile number ending with ******3210' } },
      { status: 200, body: { txnId: 'enrol-2', message: 'OTP sent to mobile number ending with ******1111' } })
    const flow = (await c.owner.post('/v1/abha/flows').send({ kind: 'create_aadhaar', aadhaar: AADHAAR, consent: CONSENT }).expect(201)).body.data
    answer('/abha/api/v3/enrollment/enrol/byAadhaar', { status: 200, body: { txnId: 'enrol-2', isNew: true, tokens: { token: 'x-token-2' }, ABHAProfile: { ...ENROL_PROFILE, mobile: null } } })
    const waiting = (await c.owner.post(`/v1/abha/flows/${flow.id}/verify`).send({ otp: '123456', mobile: '9811111111' }).expect(200)).body.data
    expect(waiting).toMatchObject({ step: 'mobile_otp_sent', maskedMobile: '******1111', enrolMobileLast4: '1111', otp: { sends: 1, resendsLeft: 2 } })
    const mobileOtp = callsTo('/abha/api/v3/enrollment/request/otp')[1]!
    expect(mobileOtp.body).toMatchObject({ txnId: 'enrol-2', scope: ['abha-enrol', 'mobile-verify'], loginHint: 'mobile', otpSystem: 'abdm' })
    expect(decrypt(mobileOtp.body!.loginId)).toBe('9811111111')
    answer('/abha/api/v3/enrollment/auth/byAbdm', { status: 200, body: { txnId: 'enrol-2', authResult: 'success' } })
    expect((await c.owner.post(`/v1/abha/flows/${flow.id}/verify`).send({ otp: '654321' }).expect(200)).body.data.step).toBe('address')
  })
})

describe('finding and verifying an existing ABHA', () => {
  it('lists the ABHAs on a mobile before any OTP, sends the OTP to the one chosen, and links it to the record', async () => {
    const c = await clinic()
    await c.owner.post('/v1/abha/flows').send({ kind: 'find_mobile', mobile: '98765' }).expect(422).expect((res) => expect(res.body.error.message).toBe('Please enter a valid mobile number.'))

    answer('/abha/api/v3/profile/account/abha/search', { status: 200, body: [{ txnId: 'search-0', ABHA: [] }] })
    const none = (await c.owner.post('/v1/abha/flows').send({ kind: 'find_mobile', mobile: '9876543210' }).expect(201)).body.data
    expect(none).toMatchObject({ step: 'not_found', message: 'ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number.' })

    answer('/abha/api/v3/profile/account/abha/search', { status: 200, body: [{ txnId: 'search-1', ABHA: [{ index: 1, ABHANumber: 'xx-xxxx-xxxx-0001', name: 'Sita Kumar', gender: 'F' }, { index: 2, ABHANumber: 'xx-xxxx-xxxx-9012', name: 'Ravi Kumar', gender: 'M' }] }] })
    const flow = (await c.owner.post('/v1/abha/flows').send({ kind: 'find_mobile', mobile: '9876543210' }).expect(201)).body.data
    expect(flow).toMatchObject({ step: 'choose_account', accounts: [{ index: 1, name: 'Sita Kumar' }, { index: 2, name: 'Ravi Kumar' }] })
    expect(callsTo('/abha/api/v3/profile/login/request/otp')).toHaveLength(0)
    expect(decrypt(callsTo('/abha/api/v3/profile/account/abha/search')[1]!.body!.mobile)).toBe('9876543210')

    answer('/abha/api/v3/profile/login/request/otp', { status: 200, body: { txnId: 'search-1', message: 'OTP sent to mobile number ending with ******3210' } })
    await c.owner.post(`/v1/abha/flows/${flow.id}/otp`).send({ index: 9 }).expect(422)
    expect((await c.owner.post(`/v1/abha/flows/${flow.id}/otp`).send({ index: 2 }).expect(200)).body.data).toMatchObject({ step: 'otp_sent', accounts: [{ index: 2 }] })
    const otp = callsTo('/abha/api/v3/profile/login/request/otp')[0]!
    expect(otp.body).toMatchObject({ scope: ['abha-login', 'search-abha', 'mobile-verify'], loginHint: 'index', otpSystem: 'abdm', txnId: 'search-1' })
    expect(decrypt(otp.body!.loginId)).toBe('2')

    answer('/abha/api/v3/profile/login/verify', { status: 200, body: { txnId: 'search-1', authResult: 'success', token: 'x-token-3', accounts: [{ ABHANumber: ABHA, preferredAbhaAddress: 'ravi.kumar1990@sbx', name: 'Ravi Kumar' }] } })
    answer('/abha/api/v3/profile/account', { status: 200, body: PROFILE })
    const verified = (await c.owner.post(`/v1/abha/flows/${flow.id}/verify`).send({ otp: '123456' }).expect(200)).body.data
    expect(verified).toMatchObject({ step: 'verified', profile: { abhaNumber: ABHA } })

    // An existing record with the same mobile is offered; the desk links the ABHA to it.
    const existing = (await c.owner.post('/v1/patients').send(patientBody(c.branchId)).expect(201)).body.data
    expect((await c.owner.get(`/v1/abha/flows/${flow.id}`).expect(200)).body.data.matches).toEqual([expect.objectContaining({ id: existing.id })])
    const linked = (await c.owner.post(`/v1/abha/flows/${flow.id}/link`).send({ patientId: existing.id }).expect(200)).body.data
    expect(linked.current).toMatchObject({ abhaNumber: ABHA, source: 'find_mobile' })

    // A verified ABHA is not edited away on the patient form; unlinking keeps the history.
    const current = (await c.owner.get(`/v1/patients/${existing.id}`).expect(200)).body.data
    await c.owner.patch(`/v1/patients/${existing.id}`).send({ ...patientBody(c.branchId), abhaNumber: '91-0000-0000-0001', version: current.version }).expect(409)
      .expect((res) => expect(res.body.error.code).toBe('ABHA_VERIFIED'))
    await c.owner.post(`/v1/abha/patients/${existing.id}/unlink`).send({ reason: 'Linked to the wrong family member' }).expect(200)
    const after = (await c.owner.get(`/v1/abha/patients/${existing.id}`).expect(200)).body.data
    expect(after).toMatchObject({ current: null, history: [expect.objectContaining({ abhaNumber: ABHA, unlinkReason: 'Linked to the wrong family member' })] })
    expect((await c.owner.get(`/v1/patients/${existing.id}`).expect(200)).body.data.abhaNumber).toBeNull()
  })

  it('stops a third resend without calling ABDM', async () => {
    const c = await clinic()
    answer('/abha/api/v3/profile/login/request/otp', ...Array.from({ length: 3 }, () => ({ status: 200, body: { txnId: 'login-1', message: 'OTP sent to mobile number ending with ******3210' } })))
    const flow = (await c.owner.post('/v1/abha/flows').send({ kind: 'login_abha_number', abhaNumber: '91123456789012', otpSystem: 'abdm' }).expect(201)).body.data
    const sent = callsTo('/abha/api/v3/profile/login/request/otp')[0]!
    expect(sent.body).toMatchObject({ scope: ['abha-login', 'mobile-verify'], loginHint: 'abha-number', otpSystem: 'abdm' })
    expect(decrypt(sent.body!.loginId)).toBe(ABHA)
    const rewind = () => ctx.prisma.abhaFlow.update({ where: { id: flow.id }, data: { lastOtpAt: new Date(Date.now() - 61_000) } })
    for (const left of [1, 0]) {
      await rewind()
      expect((await c.owner.post(`/v1/abha/flows/${flow.id}/resend`).expect(200)).body.data.otp.resendsLeft).toBe(left)
    }
    expect(callsTo('/abha/api/v3/profile/login/request/otp').map((call) => call.body!.txnId)).toEqual([undefined, 'login-1', 'login-1'])
    await rewind()
    await c.owner.post(`/v1/abha/flows/${flow.id}/resend`).expect(429).expect((res) => expect(res.body.error.message).toBe(RESEND_LIMIT_MESSAGE))
    expect(callsTo('/abha/api/v3/profile/login/request/otp')).toHaveLength(3)
  })

  it('offers only the methods an ABHA address lists, and has no card for an address without an ABHA number', async () => {
    const c = await clinic()
    answer('/abha/api/v3/phr/web/login/abha/search', { status: 200, body: { abhaAddress: 'ravi.k@sbx', authMethods: ['MOBILE_OTP', 'PASSWORD'] } })
    const flow = (await c.owner.post('/v1/abha/flows').send({ kind: 'login_abha_address', abhaAddress: 'ravi.k@sbx' }).expect(201)).body.data
    expect(flow).toMatchObject({ step: 'choose_method', methods: ['abdm'] })
    await c.owner.post(`/v1/abha/flows/${flow.id}/otp`).send({ otpSystem: 'aadhaar' }).expect(422)
    answer('/abha/api/v3/phr/web/login/abha/request/otp', { status: 200, body: { txnId: 'addr-1', message: 'OTP sent to mobile number ending with ******3210' } })
    await c.owner.post(`/v1/abha/flows/${flow.id}/otp`).send({ otpSystem: 'abdm' }).expect(200)
    expect(decrypt(callsTo('/abha/api/v3/phr/web/login/abha/request/otp')[0]!.body!.loginId)).toBe('ravi.k@sbx')
    answer('/abha/api/v3/phr/web/login/abha/verify', { status: 200, body: { txnId: 'addr-1', token: 'x-token-4' } })
    answer('/abha/api/v3/phr/web/login/profile/abha-profile', { status: 200, body: { abhaAddress: 'ravi.k@sbx', fullName: 'Ravi Kumar', gender: 'M', dateOfBirth: '07-03-1990', mobile: '9876543210' } })
    const verified = (await c.owner.post(`/v1/abha/flows/${flow.id}/verify`).send({ otp: '123456' }).expect(200)).body.data
    expect(verified).toMatchObject({ step: 'verified', profile: { abhaAddress: 'ravi.k@sbx', abhaNumber: null } })
    await c.owner.get(`/v1/abha/flows/${flow.id}/card`).expect(422).expect((res) => expect(res.body.error.code).toBe('ABHA_CARD_UNAVAILABLE'))
    await c.owner.post(`/v1/abha/flows/${flow.id}/mobile-update/otp`).send({ mobile: '9811111111' }).expect(422)
  })

  it('asks which account when one Aadhaar answers with several, and offers creation when it has none', async () => {
    const c = await clinic()
    answer('/abha/api/v3/profile/login/request/otp', { status: 200, body: { txnId: 'aad-1', message: 'OTP sent to Aadhaar registered mobile number ending with ******3210' } })
    const flow = (await c.owner.post('/v1/abha/flows').send({ kind: 'login_aadhaar', aadhaar: AADHAAR }).expect(201)).body.data
    answer('/abha/api/v3/profile/login/verify', { status: 200, body: { txnId: 'aad-1', token: 't-token', accounts: [{ ABHANumber: ABHA, name: 'Ravi Kumar' }, { ABHANumber: '91-1234-5678-0000', name: 'Ravi K' }] } })
    expect((await c.owner.post(`/v1/abha/flows/${flow.id}/verify`).send({ otp: '123456' }).expect(200)).body.data).toMatchObject({ step: 'choose_account', accounts: [{ abhaNumber: ABHA }, { abhaNumber: '91-1234-5678-0000' }] })
    answer('/abha/api/v3/profile/login/verify/user', { status: 200, body: { token: 'x-token-5' } })
    answer('/abha/api/v3/profile/account', { status: 200, body: PROFILE })
    expect((await c.owner.post(`/v1/abha/flows/${flow.id}/account`).send({ abhaNumber: ABHA }).expect(200)).body.data.step).toBe('verified')
    const chosen = callsTo('/abha/api/v3/profile/login/verify/user')[0]!
    expect(chosen.headers['T-token']).toBe('Bearer t-token')
    expect(chosen.body).toEqual({ ABHANumber: ABHA, txnId: 'aad-1' })

    answer('/abha/api/v3/profile/login/request/otp', { status: 200, body: { txnId: 'aad-2', message: 'OTP sent to Aadhaar registered mobile number ending with ******3210' } })
    const lookup = (await c.owner.post('/v1/abha/flows').send({ kind: 'login_aadhaar', aadhaar: AADHAAR }).expect(201)).body.data
    answer('/abha/api/v3/profile/login/verify', { status: 200, body: { txnId: 'aad-2', accounts: [] } })
    expect((await c.owner.post(`/v1/abha/flows/${lookup.id}/verify`).send({ otp: '123456' }).expect(200)).body.data).toMatchObject({ step: 'no_abha', message: 'NO ABHA user registered with this Aadhaar Number' })
    // Creation carries on without asking for the Aadhaar number again.
    answer('/abha/api/v3/enrollment/request/otp', { status: 200, body: { txnId: 'enrol-3', message: 'OTP sent to Aadhaar registered mobile number ending with ******3210' } })
    const create = (await c.owner.post(`/v1/abha/flows/${lookup.id}/create`).send(CONSENT).expect(201)).body.data
    expect(create).toMatchObject({ kind: 'create_aadhaar', step: 'otp_sent' })
    expect(decrypt(callsTo('/abha/api/v3/enrollment/request/otp')[0]!.body!.loginId)).toBe(AADHAAR)
  })

  it('keeps each journey to the person who started it', async () => {
    const c = await clinic()
    answer('/abha/api/v3/profile/account/abha/search', { status: 200, body: [{ txnId: 's', ABHA: [{ index: 1, ABHANumber: 'xx-xxxx-xxxx-9012', name: 'Ravi Kumar' }] }] })
    const flow = (await c.owner.post('/v1/abha/flows').send({ kind: 'find_mobile', mobile: '9876543210' }).expect(201)).body.data
    const roles = (await c.owner.get('/v1/roles').expect(200)).body.data as Array<{ id: string; name: string }>
    const role = roles.find((entry) => entry.name === 'Front Desk & Reception')!
    await c.owner.post('/v1/invitations').send({ email: 'desk@aura.test', roleIds: [role.id] }).expect(201)
    await ctx.browser().post('/v1/invitations/accept-new').send({ token: ctx.mail.lastInvitationToken('desk@aura.test'), fullName: 'Kavya Menon', password: PASSWORD }).expect(201)
    const browser = ctx.browser()
    await signIn(browser, 'desk@aura.test')
    // The desk may use ABHA, but not someone else's journey.
    await c.as(browser).get(`/v1/abha/flows/${flow.id}`).expect(404)
    await c.as(browser).post(`/v1/abha/flows/${flow.id}/otp`).send({ index: 1 }).expect(404)
  })
})

describe('Scan & Share at a counter', () => {
  const share = (overrides: Record<string, unknown> = {}, context = 'OPD1') => ({
    intent: 'PROFILE_SHARE',
    metaData: { hipId: FACILITY, context },
    profile: { patient: { abhaNumber: '91123456789012', abhaAddress: 'ravi.kumar1990@sbx', name: 'Ravi Kumar', gender: 'M', dayOfBirth: '7', monthOfBirth: '3', yearOfBirth: '1990', phoneNumber: '9876543210', address: { line: 'Plot 4, Madhapur', district: 'Hyderabad', state: 'TELANGANA', pincode: '500081' }, ...overrides } },
  })
  const scan = async (body: object) => {
    const requestId = crypto.randomUUID()
    await ctx.browser().post('/abdm/api/v3/hip/patient/share').unset('Origin').set('Authorization', 'Bearer sandbox-issued-token').set('REQUEST-ID', requestId).set('TIMESTAMP', new Date().toISOString()).set('X-HIP-ID', FACILITY).send(body).expect(200)
    await worker.runOnce()
    await worker.runOnce()
    return requestId
  }

  it('registers a new patient with nobody typing, answers with a counter token, and reuses the record on return', async () => {
    const c = await clinic()
    await c.owner.post('/v1/abdm/counters').send({ branchId: c.branchId, counterId: 'OPD1', name: 'OPD registration' }).expect(422)
    await c.owner.put(`/v1/abdm/facilities/${c.branchId}`).send({ facilityId: FACILITY, hipEnabled: true, hiuEnabled: false }).expect(200)
    await c.owner.post('/v1/abdm/counters').send({ branchId: c.branchId, counterId: 'OPD-1', name: 'Bad id' }).expect(422)
    const counters = (await c.owner.post('/v1/abdm/counters').send({ branchId: c.branchId, counterId: 'OPD1', name: 'OPD registration' }).expect(201)).body.data
    expect(counters[0].qrUrl).toBe(`https://phrsbx.abdm.gov.in/share-profile?hip-id=${FACILITY}&counter-id=OPD1`)
    await c.owner.post('/v1/abdm/counters').send({ branchId: c.branchId, counterId: 'OPD2', name: 'Second counter' }).expect(201)
    answer('/api/hiecm/patient-share/v3/on-share', ...Array.from({ length: 6 }, () => ({ status: 202 })))

    // 701: a first scan registers the person from the shared profile alone.
    const first = await scan(share())
    const patient = await ctx.prisma.patient.findFirstOrThrow({ where: { abhaNumber: ABHA }, include: { abhaLinks: true } })
    expect(patient).toMatchObject({ fullName: 'Ravi Kumar', title: 'Mr.', mobile: '9876543210', pinCode: '500081', gender: 'male', city: 'Hyderabad', intakeUnit: 'ABDM Scan & Share', createdById: null })
    expect(patient.dateOfBirth.toISOString().slice(0, 10)).toBe('1990-03-07')
    expect(patient.abhaLinks).toEqual([expect.objectContaining({ abhaNumber: ABHA, abhaAddress: 'ravi.kumar1990@sbx', source: 'scan_share' })])
    const onShare = callsTo('/api/hiecm/patient-share/v3/on-share')
    expect(onShare[0]!.body).toEqual({ acknowledgement: { status: 'SUCCESS', abhaAddress: 'ravi.kumar1990@sbx', profile: { context: 'OPD1', tokenNumber: 'S-01', expiry: '3600' } }, response: { requestId: first } })
    expect(onShare[0]!.headers['X-CM-ID']).toBe('sbx')
    const desk = (await c.owner.get('/v1/abdm/shares').expect(200)).body.data
    expect(desk.items).toEqual([expect.objectContaining({ tokenNumber: 'S-01', outcome: 'registered', status: 'waiting', patient: expect.objectContaining({ id: patient.id }) })])

    // 702 step 3: the same scan while the entry is open keeps the entry and its token.
    await scan(share())
    expect(callsTo('/api/hiecm/patient-share/v3/on-share')[1]!.body!.acknowledgement.profile.tokenNumber).toBe('S-01')
    expect((await c.owner.get('/v1/abdm/shares').expect(200)).body.data.total).toBe(1)

    // 702 steps 1 and 2: after the visit, a return with another ABHA address reuses the record and adds the address.
    await c.owner.post(`/v1/abdm/shares/${desk.items[0].id}/close`).expect(200)
    await scan(share({ abhaAddress: 'ravikumar.91@sbx' }))
    const link = await ctx.prisma.patientAbhaLink.findFirstOrThrow({ where: { patientId: patient.id, unlinkedAt: null } })
    expect(link).toMatchObject({ abhaAddress: 'ravikumar.91@sbx', addresses: expect.arrayContaining(['ravi.kumar1990@sbx', 'ravikumar.91@sbx']) })
    const returned = callsTo('/api/hiecm/patient-share/v3/on-share')[2]!.body!
    expect(returned.acknowledgement).toMatchObject({ abhaAddress: 'ravikumar.91@sbx', profile: { tokenNumber: 'S-02' } })

    // 702 step 4: another counter opens an entry in that counter's queue for the same record.
    await scan(share({ abhaAddress: 'ravikumar.91@sbx' }, 'OPD2'))
    expect(callsTo('/api/hiecm/patient-share/v3/on-share')[3]!.body!.acknowledgement.profile).toMatchObject({ context: 'OPD2', tokenNumber: 'S-01' })
    const open = (await c.owner.get('/v1/abdm/shares').expect(200)).body.data.items
    expect(open.map((item: { counter: { counterId: string } }) => item.counter.counterId).sort()).toEqual(['OPD1', 'OPD2'])
    expect(await ctx.prisma.patient.count()).toBe(1)
  })

  it('holds a profile a record cannot be made from, and lets the desk finish it with only what was missing', async () => {
    const c = await clinic()
    await c.owner.put(`/v1/abdm/facilities/${c.branchId}`).send({ facilityId: FACILITY, hipEnabled: true, hiuEnabled: false }).expect(200)
    await c.owner.post('/v1/abdm/counters').send({ branchId: c.branchId, counterId: 'OPD1', name: 'OPD registration' }).expect(201)
    answer('/api/hiecm/patient-share/v3/on-share', { status: 202 }, { status: 202 })

    await scan(share({ address: { line: 'Plot 4', district: 'Hyderabad', state: 'TELANGANA' } }))
    expect(await ctx.prisma.patient.count()).toBe(0)
    const held = (await c.owner.get('/v1/abdm/shares?status=held').expect(200)).body.data.items[0]
    expect(held).toMatchObject({ status: 'held', heldReason: 'The shared profile has no PIN code, which a patient record needs.', tokenNumber: 'S-01' })
    // The patient still got their token.
    expect(callsTo('/api/hiecm/patient-share/v3/on-share')[0]!.body!.acknowledgement.status).toBe('SUCCESS')
    expect((await c.owner.get(`/v1/abdm/shares/${held.id}`).expect(200)).body.data.missing).toEqual(['PIN code'])

    const patient = (await c.owner.post(`/v1/abdm/shares/${held.id}/register`).send(patientBody(c.branchId, { fullName: 'Typed Name', pinCode: '500032' })).expect(201)).body.data
    expect(patient).toMatchObject({ fullName: 'Ravi Kumar', pinCode: '500032', abhaNumber: ABHA })
    expect((await c.owner.get(`/v1/abdm/shares/${held.id}`).expect(200)).body.data).toMatchObject({ status: 'waiting', outcome: 'registered', patient: { id: patient.id } })

    // A scan for a counter that is not in use is answered as a failure and stores nothing.
    await scan(share({}, 'NOPE'))
    expect(callsTo('/api/hiecm/patient-share/v3/on-share')[1]!.body).toMatchObject({ acknowledgement: { status: 'FAILURE' }, error: { code: 'UNKNOWN_COUNTER' } })
    expect(await ctx.prisma.abdmShare.count()).toBe(1)
  })
})

describe('verifying an ABHA in the patient app', () => {
  // A patient app account on the record's mobile and date of birth, which links it to that record.
  async function appAccount(mobile: string, dateOfBirth: string, fullName: string) {
    const anon = request(ctx.app.getHttpServer())
    const phoneVerified = await anon.post('/v1/patient/auth/phone').send({ idToken: phoneProof(mobile), deviceName: 'Test phone' }).expect(200)
    const registered = await anon.post('/v1/patient/auth/register').send({ registrationToken: phoneVerified.body.data.registrationToken, fullName, email: `${mobile}@example.com`, password: 'Patient#2026' }).expect(201)
    const token = registered.body.data.token as string
    const call = (method: 'get' | 'post' | 'patch', url: string) => request(ctx.app.getHttpServer())[method](url).set('Authorization', `Bearer ${token}`)
    await call('patch', '/v1/patient/me').send({ dateOfBirth }).expect(200)
    return { get: (url: string) => call('get', url), post: (url: string) => call('post', url) }
  }

  async function listedClinic() {
    const c = await clinic()
    await ctx.prisma.branch.update({ where: { id: c.branchId }, data: { listedInPatientApp: true } })
    const patient = (await c.owner.post('/v1/patients').send(patientBody(c.branchId)).expect(201)).body.data
    return { ...c, patient }
  }

  const verifyByNumber = async (app: Awaited<ReturnType<typeof appAccount>>, orgId: string) => {
    answer('/abha/api/v3/profile/login/request/otp', { status: 200, body: { txnId: 'app-1', message: 'OTP sent to mobile number ending with ******3210' } })
    const flow = (await app.post('/v1/patient/abha/flows').send({ orgId, kind: 'login_abha_number', abhaNumber: '91123456789012', otpSystem: 'abdm' }).expect(201)).body.data
    expect(flow).toMatchObject({ step: 'otp_sent', maskedMobile: '******3210', otp: { resendsLeft: 2 } })
    answer('/abha/api/v3/profile/login/verify', { status: 200, body: { txnId: 'app-1', authResult: 'success', token: 'x-token-app', accounts: [{ ABHANumber: ABHA, preferredAbhaAddress: 'ravi.kumar1990@sbx', name: 'Ravi Kumar' }] } })
    answer('/abha/api/v3/profile/account', { status: 200, body: PROFILE })
    return (await app.post(`/v1/patient/abha/flows/${flow.id}/verify`).send({ otp: '123456' }).expect(200)).body.data
  }

  it('verifies the patient’s own ABHA and links it to their record, never another', async () => {
    const c = await listedClinic()
    const app = await appAccount('9876543210', '1990-03-07', 'Ravi Kumar')
    expect((await app.get('/v1/patient/abha').expect(200)).body.data).toEqual([{ orgId: c.orgId, clinic: 'Aura Health', fullName: 'Ravi Kumar', mrn: c.patient.mrn, abha: null }])

    // Creation needs Aadhaar and a consent explained at the desk, so the app cannot start it.
    await app.post('/v1/patient/abha/flows').send({ orgId: c.orgId, kind: 'create_aadhaar', aadhaar: AADHAAR }).expect(400)
    await app.post('/v1/patient/abha/flows').send({ orgId: c.orgId, kind: 'login_aadhaar', aadhaar: AADHAAR }).expect(400)
    // A clinic the account has no record at is refused.
    const other = await clinic('owner@other.test')
    await app.post('/v1/patient/abha/flows').send({ orgId: other.orgId, kind: 'login_abha_number', abhaNumber: '91123456789012' }).expect(404)

    const verified = await verifyByNumber(app, c.orgId)
    expect(verified).toMatchObject({ step: 'verified', linked: null, profile: { abhaNumber: ABHA, name: 'Ravi Kumar' } })
    // The patient's view names no record: no matches, no linked record, no desk-only steps.
    for (const key of ['matches', 'linkedTo', 'patient', 'mobileUpdate']) expect(verified).not.toHaveProperty(key)

    // The journey answers only to the account that started it.
    await c.owner.get(`/v1/abha/flows/${verified.id}`).expect(404)
    const stranger = await appAccount('9811111111', '1985-01-01', 'Someone Else')
    await stranger.get(`/v1/patient/abha/flows/${verified.id}`).expect(404)
    await stranger.post(`/v1/patient/abha/flows/${verified.id}/link`).expect(404)

    const linked = (await app.post(`/v1/patient/abha/flows/${verified.id}/link`).expect(200)).body.data
    expect(linked).toMatchObject({ orgId: c.orgId, abha: { abhaNumber: ABHA, abhaAddress: 'ravi.kumar1990@sbx', source: 'patient_app' } })
    const desk = (await c.owner.get(`/v1/abha/patients/${c.patient.id}`).expect(200)).body.data
    expect(desk.current).toMatchObject({ abhaNumber: ABHA, source: 'patient_app', linkedBy: null })
    const flowRow = await ctx.prisma.abhaFlow.findUniqueOrThrow({ where: { id: verified.id } })
    expect(flowRow).toMatchObject({ createdById: null, step: 'completed', patientId: c.patient.id })
    expect(flowRow.patientAccountId).toEqual(expect.any(String))
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: 'abha.linked', entityId: c.patient.id } })
    expect(audit).toMatchObject({ actorUserId: null, details: expect.objectContaining({ accountId: flowRow.patientAccountId, source: 'patient_app', kind: 'login_abha_number' }) })
  })

  it('shows who was given the patient’s records and what the clinic asked for, for their own record only', async () => {
    const c = await listedClinic()
    const app = await appAccount('9876543210', '1990-03-07', 'Ravi Kumar')
    const otherPatient = (await c.owner.post('/v1/patients').send(patientBody(c.branchId, { fullName: 'Someone Else', mobile: '9811111111' })).expect(201)).body.data
    const staffUser = await ctx.prisma.user.findFirstOrThrow({ where: { memberships: { some: { orgId: c.orgId } } } })
    const day = (value: string) => new Date(`${value}T00:00:00.000Z`)

    // Records this clinic sent out, as the HIP: one consent and one visit's prescription sent under it.
    const consentFor = (patientId: string, consentId: string, hiuName: string) => ctx.prisma.abdmConsent.create({
      data: { orgId: c.orgId, branchId: c.branchId, facilityId: FACILITY, consentId, status: 'granted', abhaAddress: 'ravi.kumar1990@sbx', patientId, hiTypes: ['Prescription'], careContexts: ['V-1'], dateFrom: day('2025-01-01'), dateTo: day('2026-12-01'), eraseAt: day('2027-01-01'), purposeCode: 'CAREMGT', purposeText: 'Care Management', hiuName, requesterName: 'Dr. Meera Rao', detail: 'sealed' },
    })
    const consent = await consentFor(c.patient.id, 'consent-own', 'City Hospital')
    await consentFor(otherPatient.id, 'consent-other', 'Hidden Hospital')
    const encounter = await ctx.prisma.encounter.create({ data: { orgId: c.orgId, reference: 'V-1', patientId: c.patient.id, branchId: c.branchId, type: 'Consultation', reason: 'Fever', createdById: staffUser.id, signedAt: day('2026-11-02') } })
    const transfer = await ctx.prisma.abdmDataTransfer.create({ data: { orgId: c.orgId, branchId: c.branchId, facilityId: FACILITY, consentRowId: consent.id, abdmTransactionId: 'tx-1', status: 'transferred', dateFrom: consent.dateFrom, dateTo: consent.dateTo, dataPushUrl: 'https://hiu.example/push', keyMaterial: 'sealed' } })
    await ctx.prisma.abdmDisclosure.create({ data: { orgId: c.orgId, transferId: transfer.id, consentRowId: consent.id, patientId: c.patient.id, encounterId: encounter.id, hiType: 'Prescription', status: 'delivered', hiuName: 'City Hospital', purposeCode: 'CAREMGT' } })

    // Records this clinic asked another facility for, as the HIU, with one record received.
    const requested = await ctx.prisma.abdmConsentRequest.create({
      data: { orgId: c.orgId, branchId: c.branchId, facilityId: FACILITY, patientId: c.patient.id, abhaAddress: 'ravi.kumar1990@sbx', requestedById: staffUser.id, requesterName: 'Dr. Anil Rao', requesterRegNo: 'TSMC-12345', purposeCode: 'CAREMGT', hiTypes: ['DiagnosticReport'], dateFrom: day('2024-01-01'), dateTo: day('2026-12-01'), eraseAt: day('2027-01-15'), status: 'granted', decidedAt: day('2026-12-02') },
    })
    const artefact = await ctx.prisma.abdmConsentArtefact.create({ data: { orgId: c.orgId, requestRowId: requested.id, facilityId: FACILITY, consentId: 'artefact-1', status: 'granted', hipName: 'Lab One', hiTypes: ['DiagnosticReport'], careContexts: ['LAB-9'], eraseAt: day('2027-01-15'), dataStatus: 'received' } })
    await ctx.prisma.abdmReceivedRecord.create({ data: { orgId: c.orgId, artefactId: artefact.id, patientId: c.patient.id, careContextReference: 'LAB-9', hiType: 'DiagnosticReport', title: 'Blood test', contentHash: 'hash-1', content: 'sealed', eraseAt: day('2027-01-15') } })

    const [clinicView] = (await app.get('/v1/patient/abha/sharing').expect(200)).body.data
    expect(clinicView).toMatchObject({ orgId: c.orgId, clinic: 'Aura Health' })
    expect(clinicView.shared).toEqual([expect.objectContaining({ hiuName: 'City Hospital', requesterName: 'Dr. Meera Rao', status: 'granted', hiTypes: ['Prescription'], sent: [{ hiType: 'Prescription', status: 'delivered', sentAt: expect.any(String), visitDate: '2026-11-02T00:00:00.000Z' }] })])
    expect(clinicView.requested).toEqual([expect.objectContaining({ requesterName: 'Dr. Anil Rao', status: 'granted', branch: expect.any(String), facilities: [expect.objectContaining({ hipName: 'Lab One', status: 'granted', records: 1 })] })])
    // Never another patient's consent, a consent body, record contents or a doctor's registration number.
    const body = JSON.stringify(clinicView)
    for (const hidden of ['Hidden Hospital', 'sealed', 'TSMC-12345', 'Blood test', 'consent-own', 'artefact-1']) expect(body).not.toContain(hidden)

    // An account with no record at the clinic sees nothing.
    const stranger = await appAccount('9822222222', '1985-01-01', 'No Record')
    expect((await stranger.get('/v1/patient/abha/sharing').expect(200)).body.data).toEqual([])
  })

  it('reports an ABHA already on another record without naming it, and refuses the link', async () => {
    const c = await listedClinic()
    // A second record at the clinic already carries this ABHA number.
    await c.owner.post('/v1/patients').send(patientBody(c.branchId, { fullName: 'Ravi K Other', mobile: '9822222222', abhaNumber: ABHA })).expect(201)
    const app = await appAccount('9876543210', '1990-03-07', 'Ravi Kumar')
    const verified = await verifyByNumber(app, c.orgId)
    expect(verified.linked).toBeNull()
    const refused = await app.post(`/v1/patient/abha/flows/${verified.id}/link`).expect(409)
    expect(refused.body.error.code).toBe('ABHA_ALREADY_LINKED')
    expect(JSON.stringify(refused.body)).not.toContain('Ravi K Other')
    expect((await app.get('/v1/patient/abha').expect(200)).body.data[0].abha).toBeNull()
  })
})
