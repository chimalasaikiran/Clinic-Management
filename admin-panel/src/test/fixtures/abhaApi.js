import { ApiError } from '../../lib/api'

// An in-memory stand-in for the ABHA routes (backend/src/modules/abha), following the same steps as the server:
// start → otp_sent → (mobile_otp_sent) → address → verified for creation, and the choose steps of the other routes.
// The values are sandbox-style test identities, never a real person's. `calls` records what the screens sent.

export const TEST_PROFILE = {
  abhaNumber: '91-1111-2222-3333',
  abhaAddress: 'test.patient1990@sbx',
  addresses: ['test.patient1990@sbx'],
  name: 'Test Patient',
  gender: 'male',
  dateOfBirth: '1990-03-07',
  yearOfBirth: 1990,
  mobile: '9000000001',
  email: null,
  addressLine: 'Plot 4, Test Layout',
  district: 'Hyderabad',
  state: 'TELANGANA',
  pinCode: '500081',
  photo: null,
  kycVerified: true,
  status: 'ACTIVE',
}

const CONSENT = {
  code: 'abha-enrollment',
  version: '1.4',
  terms: 'I, hereby declare that I am voluntarily sharing my Aadhaar number and demographic information issued by UIDAI, with National Health Authority (NHA) for the sole purpose of creation of ABHA number.',
  declarations: [
    { id: 'aadhaar', required: true, text: 'I am voluntarily sharing my Aadhaar Number / Virtual ID.' },
    { id: 'other_document', required: false, text: 'I intend to create ABHA using document other than Aadhaar.' },
    { id: 'linking', required: true, text: 'I consent to usage of my ABHA address and ABHA number for linking of my legacy (past) health records.' },
    { id: 'sharing', required: true, text: 'I authorize the sharing of all my health records with healthcare provider(s).' },
    { id: 'anonymisation', required: true, text: 'I consent to the anonymization and subsequent use of my health records for public health purposes.' },
  ],
  workerConfirmation: 'I, {worker}, confirm that I have duly informed and explained the beneficiary of the contents of consent for aforementioned purposes.',
  beneficiaryConfirmation: 'I, {beneficiary}, have been explained about the consent as stated above and hereby provide my consent for the aforementioned purposes.',
  worker: 'Siddharth Verma',
  otp: { resendWaitSeconds: 60, maxResends: 2, resendLimitMessage: 'Maximum OTP resend attempts reached. Please try again after 30 mins' },
}

const clone = (value) => JSON.parse(JSON.stringify(value))

export function createAbhaApi(options = {}) {
  const state = {
    calls: [],
    flows: {},
    profile: { ...TEST_PROFILE, ...options.profile },
    accounts: options.accounts ?? [{ index: 1, abhaNumber: 'xx-xxxx-xxxx-3333', abhaAddress: 'test.patient1990@sbx', name: 'Test Patient', gender: 'male' }],
    linkedTo: options.linkedTo ?? null,
    matches: options.matches ?? [],
    links: options.links ?? {},
    counters: options.counters ?? [],
    shares: options.shares ?? [],
    // Record sharing per patient: { links: { tokens, links }, sharing: { consents, disclosures }, retry: { retried, waitSeconds } }.
    sharing: options.sharing ?? {},
    // Records from other facilities per patient: { requests, records }, and each record's FHIR document by id.
    otherRecords: options.otherRecords ?? {},
    documents: options.documents ?? {},
    // { code, message, status } to refuse the next record request with, as the server would.
    requestRefusal: options.requestRefusal ?? null,
    // When a resend is allowed: tests that press Resend pass 0 so the 60-second wait is already over.
    resendWaitMs: options.resendWaitMs ?? 60_000,
    sequence: 0,
  }
  const record = (name, ...args) => state.calls.push([name, ...args])

  const otpOpen = (flow, extra = {}) => Object.assign(flow, { otp: { sends: 1, resendsLeft: 2, resendAvailableAt: new Date(Date.now() + state.resendWaitMs).toISOString() }, ...extra })
  const view = (flow) => clone({ ...flow, linkedTo: flow.step === 'verified' ? state.linkedTo : null, matches: flow.step === 'verified' ? state.matches : [] })
  const flowFor = (id) => {
    const flow = state.flows[id]
    if (!flow) throw new ApiError(404, 'NOT_FOUND', 'ABHA journey not found.')
    return flow
  }
  const verified = (flow) => Object.assign(flow, { step: 'verified', otp: null, profile: clone(state.profile) })

  const abhaApi = {
    consent: async () => clone(CONSENT),
    start: async (body) => {
      record('start', body)
      const id = `flow-${++state.sequence}`
      const flow = { id, kind: body.kind, step: 'otp_sent', message: null, maskedMobile: null, otp: null, enrolMobileLast4: null, methods: [], accounts: [], isNew: null, profile: null, mobileUpdate: null, patient: null }
      state.flows[id] = flow
      if (body.kind === 'find_mobile') {
        Object.assign(flow, state.accounts.length ? { step: 'choose_account', accounts: state.accounts } : { step: 'not_found', message: 'ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number.' })
      } else if (body.kind === 'login_abha_address') {
        Object.assign(flow, { step: 'choose_method', methods: ['abdm'] })
      } else {
        otpOpen(flow, { message: 'OTP sent to Aadhaar registered mobile number ending with ******0001', maskedMobile: '******0001' })
      }
      return view(flow)
    },
    flow: async (id) => view(flowFor(id)),
    requestOtp: async (id, body) => {
      record('requestOtp', id, body)
      const flow = flowFor(id)
      if (flow.kind === 'find_mobile') flow.accounts = flow.accounts.filter((account) => account.index === body.index)
      otpOpen(flow, { step: 'otp_sent', message: 'OTP sent to mobile number ending with ******0001', maskedMobile: '******0001' })
      return view(flow)
    },
    resend: async (id) => {
      record('resend', id)
      const flow = flowFor(id)
      if (flow.otp.resendsLeft <= 0) throw new ApiError(429, 'OTP_RESEND_LIMIT', CONSENT.otp.resendLimitMessage)
      flow.otp = { ...flow.otp, sends: flow.otp.sends + 1, resendsLeft: flow.otp.resendsLeft - 1, resendAvailableAt: new Date(Date.now() + state.resendWaitMs).toISOString() }
      return view(flow)
    },
    verify: async (id, body) => {
      record('verify', id, body)
      const flow = flowFor(id)
      // ABDM's own message for a wrong OTP, shown as it came.
      if (body.otp === '000000') throw new ApiError(422, 'ABDM-1204', 'UIDAI Error code : 400 : Invalid Aadhaar OTP value.')
      if (flow.step === 'update_otp_sent') {
        verified(flow)
        flow.mobileUpdate = { ...flow.mobileUpdate, verified: true }
        flow.profile.mobile = flow.pendingMobile
        return view(flow)
      }
      if (flow.kind === 'create_aadhaar' && flow.step === 'otp_sent') {
        flow.profile = { ...clone(state.profile), abhaAddress: null, addresses: [] }
        flow.isNew = true
        if (body.mobile === state.profile.mobile) Object.assign(flow, { step: 'address', otp: null })
        else otpOpen(flow, { step: 'mobile_otp_sent', enrolMobileLast4: body.mobile.slice(-4), message: `OTP sent to mobile number ending with ******${body.mobile.slice(-4)}`, maskedMobile: `******${body.mobile.slice(-4)}` })
        return view(flow)
      }
      if (flow.step === 'mobile_otp_sent') {
        Object.assign(flow, { step: 'address', otp: null })
        return view(flow)
      }
      if (options.severalAccounts && flow.kind === 'login_aadhaar') {
        Object.assign(flow, { step: 'choose_account', otp: null, accounts: options.severalAccounts })
        return view(flow)
      }
      return view(verified(flow))
    },
    chooseAccount: async (id, abhaNumber) => {
      record('chooseAccount', id, abhaNumber)
      return view(verified(flowFor(id)))
    },
    suggestions: async (id) => {
      record('suggestions', id)
      return { suggestions: ['test.patient1990', 'testpatient.90', 'patient.test07'], current: [] }
    },
    setAddress: async (id, abhaAddress) => {
      record('setAddress', id, abhaAddress)
      const flow = flowFor(id)
      if (abhaAddress === 'taken.address') throw new ApiError(422, 'ABDM-1213', 'ABHA address already exists.')
      verified(flow)
      if (abhaAddress) flow.profile.abhaAddress = `${abhaAddress}@sbx`
      return view(flow)
    },
    createFromLogin: async (id, consent) => {
      record('createFromLogin', id, consent)
      return abhaApi.start({ kind: 'create_aadhaar' })
    },
    updateMobile: async (id, mobile) => {
      record('updateMobile', id, mobile)
      const flow = flowFor(id)
      flow.pendingMobile = mobile
      otpOpen(flow, { step: 'update_otp_sent', mobileUpdate: { last4: mobile.slice(-4), verified: false }, message: `OTP sent to mobile number ending with ******${mobile.slice(-4)}` })
      return view(flow)
    },
    link: async (id, patientId) => {
      record('link', id, patientId)
      const flow = flowFor(id)
      Object.assign(flow, { step: 'completed' })
      state.links[patientId] = { patientId, current: { id: 'link-1', abhaNumber: flow.profile.abhaNumber, abhaAddress: flow.profile.abhaAddress, addresses: flow.profile.addresses, kycVerified: true, source: flow.kind === 'create_aadhaar' ? 'created' : 'abha_number', linkedAt: '2026-12-20T05:00:00.000Z', unlinkedAt: null, unlinkReason: null, linkedBy: { fullName: 'Siddharth Verma' }, unlinkedBy: null }, unverifiedNumber: null, history: [], consents: [] }
      return clone(state.links[patientId])
    },
    register: async (id, body) => {
      record('register', id, body)
      flowFor(id).step = 'completed'
      return { id: 'pt-abha-new', mrn: 'PT-000300', ...body }
    },
    sharingLinks: async (patientId) => clone(state.sharing[patientId]?.links ?? { tokens: [], links: [] }),
    sharing: async (patientId) => clone(state.sharing[patientId]?.sharing ?? { consents: [], disclosures: [] }),
    retryLinks: async (patientId) => {
      record('retryLinks', patientId)
      const entry = state.sharing[patientId]
      const result = entry?.retry ?? { retried: true, waitSeconds: 0 }
      if (result.retried && entry?.links) entry.links.tokens = entry.links.tokens.filter((token) => token.status !== 'refused')
      return clone(result)
    },
    otherRecords: async (patientId) => clone(state.otherRecords[patientId] ?? { requests: [], records: [] }),
    requestRecords: async (patientId, body) => {
      record('requestRecords', patientId, body)
      if (state.requestRefusal) {
        const { status = 422, code, message } = state.requestRefusal
        throw new ApiError(status, code, message)
      }
      const entry = (state.otherRecords[patientId] ??= { requests: [], records: [] })
      const created = { id: `rr-${++state.sequence}`, status: 'requested', hiTypes: body.hiTypes, dateFrom: `${body.dateFrom}T00:00:00.000Z`, dateTo: `${body.dateTo}T18:29:59.999Z`, eraseAt: '2027-01-19T00:00:00.000Z', requesterName: 'Siddharth Verma', requestedBy: { fullName: 'Siddharth Verma' }, purposeCode: 'CAREMGT', errorCode: null, errorMessage: null, createdAt: '2026-12-20T06:00:00.000Z', decidedAt: null, artefacts: [] }
      entry.requests.unshift(created)
      return clone(created)
    },
    checkRequest: async (id) => {
      record('checkRequest', id)
      return clone(Object.values(state.otherRecords).flatMap((entry) => entry.requests).find((request) => request.id === id))
    },
    refetchRecords: async (artefactId) => {
      record('refetchRecords', artefactId)
      const request = Object.values(state.otherRecords).flatMap((entry) => entry.requests).find((entry) => entry.artefacts.some((artefact) => artefact.id === artefactId))
      request.artefacts.find((artefact) => artefact.id === artefactId).dataStatus = 'requested'
      return clone(request)
    },
    openRecord: async (id) => {
      record('openRecord', id)
      const found = Object.values(state.otherRecords).flatMap((entry) => entry.records).find((entry) => entry.id === id)
      if (!found) throw new ApiError(404, 'NOT_FOUND', 'Record not found.')
      return clone({ ...found, bundle: state.documents[id] })
    },
    forPatient: async (patientId) => clone(state.links[patientId] ?? { patientId, current: null, unverifiedNumber: null, history: [], consents: [] }),
    unlink: async (patientId, reason) => {
      record('unlink', patientId, reason)
      const entry = state.links[patientId]
      entry.history = [{ ...entry.current, unlinkedAt: '2026-12-20T06:00:00.000Z', unlinkReason: reason, unlinkedBy: { fullName: 'Siddharth Verma' } }]
      entry.current = null
      return clone(entry)
    },
    cardUrl: (id) => `/v1/abha/flows/${id}/card?orgId=org-1`,
  }

  const scanShareApi = {
    counters: async () => clone(state.counters),
    addCounter: async (body) => {
      record('addCounter', body)
      state.counters.push({ id: `counter-${state.counters.length + 1}`, counterId: body.counterId, name: body.name, active: true, createdAt: '2026-12-20T05:00:00.000Z', branch: { id: body.branchId, name: 'Main Clinic' }, facilityId: 'IN3610000001', qrUrl: `https://phrsbx.abdm.gov.in/share-profile?hip-id=IN3610000001&counter-id=${body.counterId}` })
      return clone(state.counters)
    },
    updateCounter: async (id, body) => {
      record('updateCounter', id, body)
      Object.assign(state.counters.find((counter) => counter.id === id), body)
      return clone(state.counters)
    },
    list: async (query) => {
      record('shares.list', query)
      const items = state.shares.filter((share) => share.status === (query.status ?? 'waiting'))
      return { items: clone(items), page: 1, pageSize: 25, total: items.length }
    },
    detail: async (id) => {
      const share = state.shares.find((entry) => entry.id === id)
      return clone({ ...share, profile: share.profile ?? null, missing: share.missing ?? [] })
    },
    assign: async (id, patientId) => {
      record('assign', id, patientId)
      Object.assign(state.shares.find((entry) => entry.id === id), { status: 'waiting', outcome: 'matched', heldReason: null })
      return scanShareApi.detail(id)
    },
    register: async (id, body) => {
      record('shares.register', id, body)
      Object.assign(state.shares.find((entry) => entry.id === id), { status: 'waiting', outcome: 'registered' })
      return { id: 'pt-share-new', mrn: 'PT-000301', ...body }
    },
    close: async (id) => {
      record('close', id)
      Object.assign(state.shares.find((entry) => entry.id === id), { status: 'closed' })
      return scanShareApi.detail(id)
    },
  }

  return { state, abhaApi, scanShareApi }
}
