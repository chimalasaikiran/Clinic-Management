import { Injectable } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { AppError, conflict, forbidden, notFound, unprocessable } from '../../common/errors/app-error'
import { RateLimitService } from '../../common/security/rate-limit.service'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { PrismaService } from '../../database/prisma.service'
import type { AbhaFlowKind } from '../../generated/prisma/client'
import { AbdmGateway } from '../abdm/gateway.client'
import { openJson, sealJson } from '../abdm/sealed'
import { PatientsService } from '../patients/patients.service'
import { AbhaClient } from './abha.client'
import { viaAbdm } from './abha.errors'
import {
  AADHAAR_INVALID,
  AbhaAccount,
  AbhaProfile,
  addressMethods,
  ConsentAnswer,
  consentProblem,
  ENROLMENT_CONSENT,
  ENROLMENT_DECLARATIONS,
  formatAbhaNumber,
  isAadhaar,
  isAbhaAddressLocal,
  isMobile,
  isOtp,
  MAX_RESENDS,
  maskedMobile,
  MOBILE_INVALID,
  OtpSystem,
  readAccounts,
  readEnrolment,
  readMobileSearch,
  readProfile,
  resendGate,
  RESEND_WAIT_SECONDS,
} from './abha.logic'

// A journey lives as long as ABDM's user token (1800 seconds), counted again from each verification.
const FLOW_MINUTES = 30
const NOT_FOUND_BY_MOBILE = 'ABHA details not found. We did not find any ABHA number linked to this mobile number. Please use an ABHA-linked mobile number.'
const NO_ABHA_FOR_AADHAAR = 'NO ABHA user registered with this Aadhaar Number'

interface OtpRequest {
  path: string
  body: Record<string, unknown>
  operation: string
  headers?: Record<string, string>
}

// Working state, encrypted at rest. Plain identifiers are never kept: only the RSA ciphertext ABDM needs to resend.
interface FlowState {
  txnId: string | null
  otp: OtpRequest | null
  verify: { path: string; scope: string[]; operation: string } | null
  maskedMobile: string | null
  message: string | null
  accounts: AbhaAccount[]
  methods: OtpSystem[]
  // The ABHA address being signed in to (ABHA-address login) or the cipher of the Aadhaar number (to create from a
  // "no ABHA" answer without asking for it again).
  addressQuery: string | null
  aadhaarCipher: string | null
  userToken: string | null
  // Short-lived token from login verify, exchanged by verify/user for the user token when several accounts exist.
  loginToken: string | null
  profile: AbhaProfile | null
  isNew: boolean | null
  suggestions: string[] | null
  enrolMobileLast4: string | null
  mobileUpdate: { last4: string; verified: boolean } | null
}

const EMPTY: FlowState = {
  txnId: null, otp: null, verify: null, maskedMobile: null, message: null, accounts: [], methods: [], addressQuery: null, aadhaarCipher: null,
  userToken: null, loginToken: null, profile: null, isNew: null, suggestions: null, enrolMobileLast4: null, mobileUpdate: null,
}

export interface StartInput {
  kind: AbhaFlowKind
  patientId: string | null
  aadhaar?: string
  abhaNumber?: string
  abhaAddress?: string
  mobile?: string
  otpSystem?: OtpSystem
  consent?: ConsentAnswer & { language?: string; beneficiaryName?: string | null }
}

type OpenFlow = Awaited<ReturnType<AbhaFlowsService['open']>>

// Who drives a journey: a staff member at the desk, or a patient verifying their own ABHA in the patient app. Exactly
// one of the two is set; a journey answers only to the one who started it.
export interface FlowActor {
  userId: string | null
  accountId: string | null
}
export const staffActor = (userId: string): FlowActor => ({ userId, accountId: null })
export const patientActor = (accountId: string): FlowActor => ({ userId: null, accountId })
const actorKey = (actor: FlowActor) => (actor.userId ? `user:${actor.userId}` : `patient:${actor.accountId}`)
// Audit rows name a staff actor in actorUserId; a patient account goes in the details.
const byPatient = (actor: FlowActor) => (actor.accountId ? { accountId: actor.accountId } : {})

@Injectable()
export class AbhaFlowsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly abha: AbhaClient,
    private readonly gateway: AbdmGateway,
    private readonly patients: PatientsService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
  ) {}

  private get key() {
    const key = this.gateway.settings.key
    if (!key || !this.abha.available) throw new AppError(503, 'ABHA_NOT_AVAILABLE', 'ABHA is not set up on this server yet: the ABDM connection and the ABHA service address are needed.')
    return key
  }

  // ABHA creation takes a consent explained by a healthcare worker, so only a staff member can start it.
  private staffOnly(actor: FlowActor) {
    if (!actor.userId) throw forbidden('ABHA_STAFF_ONLY', 'An ABHA is created at the clinic desk with Aadhaar OTP.')
    return actor.userId
  }

  async workerName(userId: string) {
    return (await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { fullName: true } })).fullName
  }

  // ─── Start ─────────────────────────────────────────────────────────────────

  async start(access: AccessContext, actor: FlowActor, input: StartInput, client: ClientInfo) {
    const key = this.key
    await this.limits.consume({ name: 'abha.flow', max: 30, windowSeconds: 600 }, actorKey(actor))
    const patient = input.patientId ? await this.patients.get(access, input.patientId) : null
    const state: FlowState = { ...EMPTY }
    let step = 'otp_sent'
    let consent: { answer: StartInput['consent']; worker: string; beneficiary: string } | null = null

    if (input.kind === 'create_aadhaar' || input.kind === 'login_aadhaar') {
      if (!input.aadhaar || !isAadhaar(input.aadhaar)) throw unprocessable('AADHAAR_INVALID', AADHAAR_INVALID)
    }
    if (input.kind === 'create_aadhaar') {
      if (!input.consent) throw unprocessable('CONSENT_REQUIRED', 'The ABHA enrolment consent must be recorded before the Aadhaar number is sent.')
      const problem = consentProblem(input.consent)
      if (problem) throw unprocessable('CONSENT_INCOMPLETE', problem)
      const worker = await this.prisma.user.findUniqueOrThrow({ where: { id: this.staffOnly(actor) }, select: { fullName: true } })
      // The beneficiary's name comes from what the screen already holds: the record, or the name on the registration form.
      const beneficiary = patient?.fullName ?? input.consent.beneficiaryName?.trim()
      if (!beneficiary) throw unprocessable('BENEFICIARY_NAME_REQUIRED', 'Enter the patient’s name on the registration form first; the consent names them.')
      consent = { answer: input.consent, worker: worker.fullName, beneficiary }
    }

    const flowId = await this.prisma.transaction(async (tx) => {
      const row = await tx.abhaFlow.create({
        data: { orgId: access.orgId, kind: input.kind, step: 'starting', patientId: patient?.id ?? null, createdById: actor.userId, patientAccountId: actor.accountId, expiresAt: this.expiry() },
        select: { id: true },
      })
      if (consent) {
        await tx.abhaEnrolmentConsent.create({
          data: {
            orgId: access.orgId,
            flowId: row.id,
            patientId: patient?.id ?? null,
            code: ENROLMENT_CONSENT.code,
            termsVersion: ENROLMENT_CONSENT.version,
            language: consent.answer?.language ?? 'en',
            declarations: Object.fromEntries(ENROLMENT_DECLARATIONS.map((item) => [item.id, consent.answer?.declarations[item.id] === true])),
            beneficiaryName: consent.beneficiary.slice(0, 120),
            workerUserId: actor.userId,
            workerName: consent.worker.slice(0, 120),
          },
        })
      }
      return row.id
    })

    const ctx = { orgId: access.orgId, userId: actor.userId }
    await viaAbdm(async () => {
      switch (input.kind) {
        case 'create_aadhaar': {
          state.aadhaarCipher = await this.abha.encrypt(input.aadhaar!)
          state.otp = { operation: 'abha.enrol.request-otp', path: '/abha/api/v3/enrollment/request/otp', body: { scope: ['abha-enrol'], loginHint: 'aadhaar', loginId: state.aadhaarCipher, otpSystem: 'aadhaar' } }
          state.verify = { operation: 'abha.enrol.by-aadhaar', path: '/abha/api/v3/enrollment/enrol/byAadhaar', scope: [] }
          await this.sendOtp(ctx, state)
          break
        }
        case 'login_aadhaar': {
          state.aadhaarCipher = await this.abha.encrypt(input.aadhaar!)
          state.otp = { operation: 'abha.login.request-otp', path: '/abha/api/v3/profile/login/request/otp', body: { scope: ['abha-login', 'aadhaar-verify'], loginHint: 'aadhaar', loginId: state.aadhaarCipher, otpSystem: 'aadhaar' } }
          state.verify = { operation: 'abha.login.verify', path: '/abha/api/v3/profile/login/verify', scope: ['abha-login', 'aadhaar-verify'] }
          await this.sendOtp(ctx, state)
          break
        }
        case 'login_abha_number': {
          const number = formatAbhaNumber(input.abhaNumber)
          if (!number) throw unprocessable('ABHA_NUMBER_INVALID', 'An ABHA number has 14 digits.')
          const system = input.otpSystem ?? 'abdm'
          const scope = ['abha-login', system === 'aadhaar' ? 'aadhaar-verify' : 'mobile-verify']
          state.otp = { operation: 'abha.login.request-otp', path: '/abha/api/v3/profile/login/request/otp', body: { scope, loginHint: 'abha-number', loginId: await this.abha.encrypt(number), otpSystem: system } }
          state.verify = { operation: 'abha.login.verify', path: '/abha/api/v3/profile/login/verify', scope }
          await this.sendOtp(ctx, state)
          break
        }
        case 'login_abha_address': {
          const address = input.abhaAddress?.trim() ?? ''
          if (!/^[A-Za-z0-9._]{1,40}@[a-z]{2,10}$/.test(address)) throw unprocessable('ABHA_ADDRESS_INVALID', 'Enter the full ABHA address, for example name@abdm.')
          // Search first, and offer exactly the methods the address supports (VRFY_ABHA_102).
          const found = await this.abha.call({ ...ctx, actorUserId: actor.userId, operation: 'abha.address.search', method: 'POST', path: '/abha/api/v3/phr/web/login/abha/search', body: { abhaAddress: address } })
          state.addressQuery = address
          state.methods = addressMethods(found.body)
          step = state.methods.length ? 'choose_method' : 'no_method'
          break
        }
        case 'find_mobile': {
          if (!input.mobile || !isMobile(input.mobile)) throw unprocessable('MOBILE_INVALID', MOBILE_INVALID)
          // The list is free and comes before any OTP; the OTP goes to the ABHA the person picks (VRFY_ABHA_302).
          const found = await this.abha.call({ ...ctx, actorUserId: actor.userId, operation: 'abha.mobile.search', method: 'POST', path: '/abha/api/v3/profile/account/abha/search', body: { scope: ['search-abha'], mobile: await this.abha.encrypt(input.mobile) } })
          const search = readMobileSearch(found.body)
          state.txnId = search.txnId
          state.accounts = search.accounts
          step = search.accounts.length ? 'choose_account' : 'not_found'
          if (!search.accounts.length) state.message = NOT_FOUND_BY_MOBILE
          break
        }
      }
    }).catch(async (error) => {
      await this.prisma.abhaFlow.update({ where: { id: flowId }, data: { step: 'failed', state: null, completedAt: new Date() } })
      throw error
    })

    const sent = state.otp && step === 'otp_sent'
    await this.prisma.abhaFlow.update({
      where: { id: flowId },
      data: { step, state: sealJson(key, state), ...(sent ? { otpSends: 1, lastOtpAt: new Date() } : {}) },
    })
    await this.audit.record({ action: 'abha.flow.started', entityType: 'abha_flow', entityId: flowId, orgId: access.orgId, actorUserId: actor.userId, details: { ...byPatient(actor), kind: input.kind, patientId: patient?.id ?? null, consentRecorded: Boolean(consent) } }, client)
    return this.view(access, actor, flowId)
  }

  // ─── OTP ───────────────────────────────────────────────────────────────────

  // The second step of the two routes that choose before any OTP: an ABHA address (by method) and a mobile number (by
  // account). Also sends the OTP that verifies a communication mobile during creation.
  async requestOtp(access: AccessContext, actor: FlowActor, id: string, input: { otpSystem?: OtpSystem; index?: number }) {
    const flow = await this.open(access, actor, id)
    const state = flow.state
    const ctx = { orgId: access.orgId, userId: actor.userId }
    if (flow.kind === 'login_abha_address' && flow.step === 'choose_method') {
      if (!input.otpSystem || !state.methods.includes(input.otpSystem)) throw unprocessable('METHOD_NOT_OFFERED', 'Choose one of the methods this ABHA address offers.')
      const scope = ['abha-address-login', input.otpSystem === 'aadhaar' ? 'aadhaar-verify' : 'mobile-verify']
      state.otp = { operation: 'abha.address.request-otp', path: '/abha/api/v3/phr/web/login/abha/request/otp', body: { scope, loginHint: 'abha-address', loginId: await viaAbdm(() => this.abha.encrypt(state.addressQuery!)), otpSystem: input.otpSystem } }
      state.verify = { operation: 'abha.address.verify', path: '/abha/api/v3/phr/web/login/abha/verify', scope }
    } else if (flow.kind === 'find_mobile' && flow.step === 'choose_account') {
      const account = state.accounts.find((entry) => entry.index === input.index)
      if (!account || account.index === null) throw unprocessable('ACCOUNT_NOT_LISTED', 'Choose one of the ABHA accounts listed for this mobile number.')
      state.otp = { operation: 'abha.mobile.request-otp', path: '/abha/api/v3/profile/login/request/otp', body: { scope: ['abha-login', 'search-abha', 'mobile-verify'], loginHint: 'index', loginId: await viaAbdm(() => this.abha.encrypt(String(account.index))), otpSystem: 'abdm', txnId: state.txnId } }
      state.verify = { operation: 'abha.mobile.verify', path: '/abha/api/v3/profile/login/verify', scope: ['abha-login', 'mobile-verify'] }
      // The chosen profile stays chosen until the OTP verifies (VRFY_ABHA_304).
      state.accounts = [account]
    } else {
      throw conflict('ABHA_STEP', 'This step is not open in this ABHA journey.')
    }
    await viaAbdm(() => this.sendOtp(ctx, state))
    await this.save(flow, state, 'otp_sent', { otpSends: 1, resends: 0, lastOtpAt: new Date() })
    return this.view(access, actor, id)
  }

  async resend(access: AccessContext, actor: FlowActor, id: string) {
    const flow = await this.open(access, actor, id)
    const state = flow.state
    if (!['otp_sent', 'mobile_otp_sent', 'update_otp_sent'].includes(flow.step) || !state.otp) throw conflict('ABHA_STEP', 'No OTP has been sent in this step.')
    const gate = resendGate(flow)
    if (!gate.ok) throw gate.code === 'OTP_RESEND_WAIT' ? new AppError(429, gate.code, gate.message, [], { 'Retry-After': String(gate.retryAfterSeconds) }) : new AppError(429, gate.code, gate.message)
    // A resend reuses the transaction of the first send (CRT_ABHA_106).
    if (state.txnId) state.otp.body = { ...state.otp.body, txnId: state.txnId }
    await viaAbdm(() => this.sendOtp({ orgId: access.orgId, userId: actor.userId }, state))
    await this.save(flow, state, flow.step, { otpSends: flow.otpSends + 1, resends: flow.resends + 1, lastOtpAt: new Date() })
    return this.view(access, actor, id)
  }

  // Verifies the OTP of the current step. A wrong OTP keeps the transaction: the person enters it again on the same
  // screen with the same txnId (CRT_ABHA_107), and ABDM's message is shown as it came.
  async verify(access: AccessContext, actor: FlowActor, id: string, input: { otp: string; mobile?: string }) {
    const flow = await this.open(access, actor, id)
    const state = flow.state
    if (!isOtp(input.otp)) throw unprocessable('OTP_INVALID', 'Enter the 6-digit OTP.')
    await this.limits.consume({ name: 'abha.verify', max: 10, windowSeconds: 600 }, flow.id)
    const ctx = { orgId: access.orgId, actorUserId: actor.userId }

    if (flow.step === 'mobile_otp_sent' || flow.step === 'update_otp_sent') return this.verifyMobile(access, actor, flow, input.otp)
    if (flow.step !== 'otp_sent' || !state.verify) throw conflict('ABHA_STEP', 'There is no OTP to verify in this step.')
    const otpValue = await viaAbdm(() => this.abha.encrypt(input.otp))

    if (flow.kind === 'create_aadhaar') {
      if (!input.mobile || !isMobile(input.mobile)) throw unprocessable('MOBILE_INVALID', 'Enter the mobile number for ABHA communication (10 digits).')
      const response = await viaAbdm(() => this.abha.call({
        ...ctx, operation: state.verify!.operation, method: 'POST', path: state.verify!.path,
        body: { authData: { authMethods: ['otp'], otp: { txnId: state.txnId, otpValue, mobile: input.mobile } }, consent: ENROLMENT_CONSENT },
      }))
      const enrolment = readEnrolment(response.body)
      Object.assign(state, { txnId: enrolment.txnId ?? state.txnId, isNew: enrolment.isNew, message: enrolment.message, userToken: enrolment.token, profile: enrolment.profile, aadhaarCipher: null, otp: null })
      // The Aadhaar-linked mobile needs no second OTP (CRT_ABHA_108); a different one is verified (CRT_ABHA_109).
      if (enrolment.profile.mobile && enrolment.profile.mobile === input.mobile) {
        await this.save(flow, state, 'address', { abhaNumber: enrolment.profile.abhaNumber, expiresAt: this.expiry() })
      } else {
        state.enrolMobileLast4 = input.mobile.slice(-4)
        state.otp = { operation: 'abha.enrol.request-mobile-otp', path: '/abha/api/v3/enrollment/request/otp', body: { txnId: state.txnId, scope: ['abha-enrol', 'mobile-verify'], loginHint: 'mobile', loginId: await viaAbdm(() => this.abha.encrypt(input.mobile!)), otpSystem: 'abdm' } }
        state.verify = { operation: 'abha.enrol.verify-mobile', path: '/abha/api/v3/enrollment/auth/byAbdm', scope: ['abha-enrol', 'mobile-verify'] }
        await viaAbdm(() => this.sendOtp({ orgId: access.orgId, userId: actor.userId }, state))
        await this.save(flow, state, 'mobile_otp_sent', { abhaNumber: enrolment.profile.abhaNumber, otpSends: 1, resends: 0, lastOtpAt: new Date(), expiresAt: this.expiry() })
      }
      await this.audit.record({ action: enrolment.isNew ? 'abha.created' : 'abha.enrolment.existing', entityType: 'abha_flow', entityId: flow.id, orgId: access.orgId, actorUserId: actor.userId, details: { ...byPatient(actor), abhaNumber: enrolment.profile.abhaNumber } }, null)
      return this.view(access, actor, flow.id)
    }

    const response = await viaAbdm(() => this.abha.call({
      ...ctx, operation: state.verify!.operation, method: 'POST', path: state.verify!.path,
      body: { scope: state.verify!.scope, authData: { authMethods: ['otp'], otp: { txnId: state.txnId, otpValue } } },
    }))
    const body = (response.body ?? {}) as Record<string, unknown>
    state.txnId = typeof body.txnId === 'string' ? body.txnId : state.txnId
    state.message = typeof body.message === 'string' ? body.message : null
    const token = typeof body.token === 'string' ? body.token : null
    state.otp = null

    if (flow.kind === 'login_abha_address') {
      state.userToken = token
      await viaAbdm(() => this.loadProfile(ctx, state, flow.kind))
      return this.finishVerification(access, actor, flow, state)
    }

    const accounts = readAccounts(body)
    if (!accounts.length) {
      if (flow.kind === 'login_aadhaar') {
        // No ABHA on this Aadhaar: offer creation, carrying on from what is held (VRFY_ABHA_403).
        state.message = NO_ABHA_FOR_AADHAAR
        await this.save(flow, state, 'no_abha', {})
        return this.view(access, actor, flow.id)
      }
      throw unprocessable('ABHA_NO_ACCOUNT', 'ABDM verified the OTP but returned no ABHA account.')
    }
    state.accounts = accounts
    state.loginToken = token
    if (accounts.length > 1) {
      await this.save(flow, state, 'choose_account', { expiresAt: this.expiry() })
      return this.view(access, actor, flow.id)
    }
    // One account continues. Its token is used directly; when ABDM wants it exchanged first, verify/user does that.
    state.userToken = token
    try {
      await this.loadProfile(ctx, state, flow.kind)
    } catch {
      await viaAbdm(() => this.chooseAccount(ctx, state, accounts[0]!))
    }
    return this.finishVerification(access, actor, flow, state)
  }

  // Several ABHA accounts answered one verification: the person picks theirs (POST profile/login/verify/user).
  async choose(access: AccessContext, actor: FlowActor, id: string, abhaNumber: string) {
    const flow = await this.open(access, actor, id)
    if (flow.step !== 'choose_account' || !flow.state.loginToken) throw conflict('ABHA_STEP', 'There is no account to choose in this step.')
    const account = flow.state.accounts.find((entry) => entry.abhaNumber === abhaNumber)
    if (!account) throw unprocessable('ACCOUNT_NOT_LISTED', 'Choose one of the ABHA accounts listed.')
    await viaAbdm(() => this.chooseAccount({ orgId: access.orgId, actorUserId: actor.userId }, flow.state, account))
    return this.finishVerification(access, actor, flow, flow.state)
  }

  // ─── Creation: ABHA address ────────────────────────────────────────────────

  async suggestions(access: AccessContext, actor: FlowActor, id: string) {
    const flow = await this.open(access, actor, id)
    if (flow.kind !== 'create_aadhaar' || flow.step !== 'address') throw conflict('ABHA_STEP', 'ABHA address suggestions are offered after creation.')
    if (!flow.state.suggestions) {
      const response = await viaAbdm(() => this.abha.call({ orgId: access.orgId, actorUserId: actor.userId, operation: 'abha.enrol.address-suggestions', method: 'GET', path: '/abha/api/v3/enrollment/enrol/suggestion', headers: { TRANSACTION_ID: flow.state.txnId ?? '' } }))
      const list = (response.body as { abhaAddressList?: unknown } | null)?.abhaAddressList
      flow.state.suggestions = Array.isArray(list) ? list.filter((value): value is string => typeof value === 'string').slice(0, 20) : []
      await this.save(flow, flow.state, flow.step, {})
    }
    return { suggestions: flow.state.suggestions, current: flow.state.profile?.addresses ?? [] }
  }

  // A person can hold several ABHA addresses, so a new one is never refused because one exists (CRT_ABHA_112).
  async setAddress(access: AccessContext, actor: FlowActor, id: string, local: string | null) {
    const flow = await this.open(access, actor, id)
    if (flow.kind !== 'create_aadhaar' || flow.step !== 'address') throw conflict('ABHA_STEP', 'The ABHA address is chosen after creation.')
    const ctx = { orgId: access.orgId, actorUserId: actor.userId }
    if (local !== null) {
      if (!isAbhaAddressLocal(local)) throw unprocessable('ABHA_ADDRESS_INVALID', 'The ABHA address does not meet the rules shown.')
      const response = await viaAbdm(() => this.abha.call({ ...ctx, operation: 'abha.enrol.address', method: 'POST', path: '/abha/api/v3/enrollment/enrol/abha-address', body: { txnId: flow.state.txnId, abhaAddress: local, preferred: 1 } }))
      const created = (response.body ?? {}) as { preferredAbhaAddress?: unknown }
      if (typeof created.preferredAbhaAddress === 'string' && flow.state.profile) {
        flow.state.profile.abhaAddress = created.preferredAbhaAddress
        flow.state.profile.addresses = [...new Set([created.preferredAbhaAddress, ...flow.state.profile.addresses])]
      }
    } else if (!flow.state.profile?.abhaAddress) {
      throw unprocessable('ABHA_ADDRESS_REQUIRED', 'This ABHA has no address yet. Choose one.')
    }
    // The full profile is read again for the display of the created ABHA (CRT_ABHA_113).
    await viaAbdm(() => this.loadProfile(ctx, flow.state, flow.kind)).catch(() => undefined)
    return this.finishVerification(access, actor, flow, flow.state)
  }

  // ─── Mobile ────────────────────────────────────────────────────────────────

  // When the record's mobile differs from the ABHA's, the person may choose to update the ABHA (VRFY_ABHA_101, 201).
  async updateMobileOtp(access: AccessContext, actor: FlowActor, id: string, mobile: string) {
    const flow = await this.open(access, actor, id)
    if (flow.step !== 'verified' || !flow.state.userToken) throw conflict('ABHA_STEP', 'Verify the ABHA first.')
    // No published call updates the mobile with an ABHA-address login's token (VRFY_ABHA_102 note).
    if (flow.kind === 'login_abha_address') throw unprocessable('MOBILE_UPDATE_UNAVAILABLE', 'ABDM offers no way to update the mobile from an ABHA-address sign-in. The patient can update it in their ABHA app.')
    if (!isMobile(mobile)) throw unprocessable('MOBILE_INVALID', MOBILE_INVALID)
    const state = flow.state
    state.otp = { operation: 'abha.profile.request-mobile-otp', path: '/abha/api/v3/profile/account/request/otp', body: { scope: ['abha-profile', 'mobile-verify'], loginHint: 'mobile', loginId: await viaAbdm(() => this.abha.encrypt(mobile)), otpSystem: 'abdm' }, headers: { 'X-token': `Bearer ${state.userToken}` } }
    state.verify = { operation: 'abha.profile.verify-mobile', path: '/abha/api/v3/profile/account/verify', scope: ['abha-profile', 'mobile-verify'] }
    state.mobileUpdate = { last4: mobile.slice(-4), verified: false }
    await viaAbdm(() => this.sendOtp({ orgId: access.orgId, userId: actor.userId }, state))
    await this.save(flow, state, 'update_otp_sent', { otpSends: 1, resends: 0, lastOtpAt: new Date() })
    return this.view(access, actor, id)
  }

  private async verifyMobile(access: AccessContext, actor: FlowActor, flow: OpenFlow, otp: string) {
    const state = flow.state
    const updating = flow.step === 'update_otp_sent'
    const otpValue = await viaAbdm(() => this.abha.encrypt(otp))
    await viaAbdm(() => this.abha.call({
      orgId: access.orgId, actorUserId: actor.userId, operation: state.verify!.operation, method: 'POST', path: state.verify!.path,
      headers: updating ? { 'X-token': `Bearer ${state.userToken}` } : undefined,
      body: { scope: state.verify!.scope, authData: { authMethods: ['otp'], otp: { txnId: state.txnId, otpValue } } },
    }))
    state.otp = null
    if (updating) {
      state.mobileUpdate = { ...state.mobileUpdate!, verified: true }
      await viaAbdm(() => this.loadProfile({ orgId: access.orgId, actorUserId: actor.userId }, state, flow.kind)).catch(() => undefined)
      await this.save(flow, state, 'verified', {})
      await this.audit.record({ action: 'abha.mobile.updated', entityType: 'abha_flow', entityId: flow.id, orgId: access.orgId, actorUserId: actor.userId, details: { ...byPatient(actor), abhaNumber: state.profile?.abhaNumber ?? null } }, null)
    } else {
      // The communication mobile is the one the ABHA card and profile show (CRT_ABHA_109).
      await this.save(flow, state, 'address', {})
    }
    return this.view(access, actor, flow.id)
  }

  // Creation from a login that found no ABHA on the Aadhaar number: the consent is taken now, the Aadhaar number is not
  // asked again (VRFY_ABHA_403).
  async createFromLogin(access: AccessContext, actor: FlowActor, id: string, consent: NonNullable<StartInput['consent']>, client: ClientInfo) {
    const flow = await this.open(access, actor, id)
    if (flow.kind !== 'login_aadhaar' || flow.step !== 'no_abha' || !flow.state.aadhaarCipher) throw conflict('ABHA_STEP', 'Creation is offered when no ABHA was found on the Aadhaar number.')
    const problem = consentProblem(consent)
    if (problem) throw unprocessable('CONSENT_INCOMPLETE', problem)
    const created = await this.startCreateWithCipher(access, actor, flow, consent, client)
    await this.save(flow, { ...EMPTY }, 'replaced', { completedAt: new Date() })
    return this.view(access, actor, created)
  }

  private async startCreateWithCipher(access: AccessContext, actor: FlowActor, from: OpenFlow, consent: NonNullable<StartInput['consent']>, client: ClientInfo) {
    const key = this.key
    const patient = from.patientId ? await this.patients.get(access, from.patientId) : null
    const beneficiary = patient?.fullName ?? consent.beneficiaryName?.trim()
    if (!beneficiary) throw unprocessable('BENEFICIARY_NAME_REQUIRED', 'Enter the patient’s name on the registration form first; the consent names them.')
    const worker = await this.prisma.user.findUniqueOrThrow({ where: { id: this.staffOnly(actor) }, select: { fullName: true } })
    const state: FlowState = { ...EMPTY, aadhaarCipher: from.state.aadhaarCipher }
    state.otp = { operation: 'abha.enrol.request-otp', path: '/abha/api/v3/enrollment/request/otp', body: { scope: ['abha-enrol'], loginHint: 'aadhaar', loginId: state.aadhaarCipher, otpSystem: 'aadhaar' } }
    state.verify = { operation: 'abha.enrol.by-aadhaar', path: '/abha/api/v3/enrollment/enrol/byAadhaar', scope: [] }
    const id = await this.prisma.transaction(async (tx) => {
      const row = await tx.abhaFlow.create({ data: { orgId: access.orgId, kind: 'create_aadhaar', step: 'starting', patientId: patient?.id ?? null, createdById: actor.userId, patientAccountId: actor.accountId, expiresAt: this.expiry() }, select: { id: true } })
      await tx.abhaEnrolmentConsent.create({
        data: {
          orgId: access.orgId, flowId: row.id, patientId: patient?.id ?? null, code: ENROLMENT_CONSENT.code, termsVersion: ENROLMENT_CONSENT.version, language: consent.language ?? 'en',
          declarations: Object.fromEntries(ENROLMENT_DECLARATIONS.map((item) => [item.id, consent.declarations[item.id] === true])),
          beneficiaryName: beneficiary.slice(0, 120), workerUserId: actor.userId, workerName: worker.fullName.slice(0, 120),
        },
      })
      return row.id
    })
    await viaAbdm(() => this.sendOtp({ orgId: access.orgId, userId: actor.userId }, state))
    await this.prisma.abhaFlow.update({ where: { id }, data: { step: 'otp_sent', state: sealJson(key, state), otpSends: 1, lastOtpAt: new Date() } })
    await this.audit.record({ action: 'abha.flow.started', entityType: 'abha_flow', entityId: id, orgId: access.orgId, actorUserId: actor.userId, details: { ...byPatient(actor), kind: 'create_aadhaar', patientId: patient?.id ?? null, consentRecorded: true, from: from.id } }, client)
    return id
  }

  // ─── Card ──────────────────────────────────────────────────────────────────

  // The ABHA card as ABDM returns it (CRT_ABHA_114). A non-KYC ABHA address has no card, and the screen says so.
  async card(access: AccessContext, actor: FlowActor, id: string) {
    const flow = await this.open(access, actor, id)
    if (!['verified', 'completed'].includes(flow.step) || !flow.state.userToken) throw conflict('ABHA_STEP', 'Verify the ABHA first.')
    const address = flow.kind === 'login_abha_address'
    if (address && !flow.state.profile?.abhaNumber) throw unprocessable('ABHA_CARD_UNAVAILABLE', 'This ABHA address has no KYC-verified ABHA number, so ABDM issues no ABHA card for it.')
    const response = await viaAbdm(() => this.abha.call({
      orgId: access.orgId, actorUserId: actor.userId, operation: address ? 'abha.address.card' : 'abha.profile.card', method: 'GET', binary: true,
      path: address ? '/abha/api/v3/phr/web/login/profile/abha/phr-card' : '/abha/api/v3/profile/account/abha-card',
      headers: { 'X-token': `Bearer ${flow.state.userToken}` },
    }))
    return { bytes: response.bytes ?? Buffer.alloc(0), contentType: response.contentType ?? 'application/octet-stream' }
  }

  // ─── Reading ───────────────────────────────────────────────────────────────

  async view(access: AccessContext, actor: FlowActor, id: string) {
    const flow = await this.open(access, actor, id, { allowClosed: true })
    const { state } = flow
    const profile = state.profile
    const [link, patient, matches] = await Promise.all([
      profile?.abhaNumber
        ? this.prisma.patientAbhaLink.findFirst({ where: { orgId: access.orgId, abhaNumber: profile.abhaNumber, unlinkedAt: null }, select: { patient: { select: { id: true, mrn: true, fullName: true, gender: true, dateOfBirth: true, mobile: true } } } })
        : null,
      flow.patientId ? this.prisma.patient.findFirst({ where: { id: flow.patientId, orgId: access.orgId }, select: { id: true, mrn: true, fullName: true, gender: true, dateOfBirth: true, mobile: true, abhaNumber: true } }) : null,
      // Before registering, the desk sees records that may be this person (CRT_ABHA_116).
      profile?.mobile && !flow.patientId
        ? this.prisma.patient.findMany({ where: { orgId: access.orgId, mobile: profile.mobile }, select: { id: true, mrn: true, fullName: true, gender: true, dateOfBirth: true, mobile: true }, take: 10, orderBy: { createdAt: 'asc' } })
        : [],
    ])
    const otpOpen = ['otp_sent', 'mobile_otp_sent', 'update_otp_sent'].includes(flow.step)
    const resendAt = flow.lastOtpAt ? new Date(flow.lastOtpAt.getTime() + RESEND_WAIT_SECONDS * 1000) : null
    const person = <T extends { dateOfBirth: Date }>(row: T | null | undefined) => (row ? { ...row, dateOfBirth: row.dateOfBirth.toISOString().slice(0, 10) } : null)
    return {
      id: flow.id,
      kind: flow.kind,
      step: flow.step,
      expiresAt: flow.expiresAt,
      message: state.message,
      maskedMobile: state.maskedMobile,
      otp: otpOpen ? { sends: flow.otpSends, resendsLeft: Math.max(0, MAX_RESENDS - flow.resends), resendAvailableAt: resendAt } : null,
      enrolMobileLast4: state.enrolMobileLast4,
      methods: state.methods,
      accounts: state.accounts.map(({ abhaNumber, abhaAddress, name, status, index, gender, kycVerified }) => ({ abhaNumber, abhaAddress, name, status, index, gender, kycVerified })),
      isNew: state.isNew,
      profile,
      mobileUpdate: state.mobileUpdate,
      patient: person(patient),
      // VRFY_ABHA_308: an ABHA already linked here opens a comparison, never a second registration.
      linkedTo: person(link?.patient),
      matches: matches.map(person),
    }
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  async load(orgId: string, id: string) {
    return this.prisma.abhaFlow.findFirst({ where: { id, orgId } })
  }

  // A journey belongs to the staff member or patient account that started it, within its organisation.
  async open(access: AccessContext, actor: FlowActor, id: string, options: { allowClosed?: boolean } = {}) {
    const row = await this.load(access.orgId, id)
    const owner = actor.userId ? row?.createdById === actor.userId : !!actor.accountId && row?.patientAccountId === actor.accountId
    if (!row || !owner) throw notFound('ABHA journey not found.')
    if (!options.allowClosed) {
      if (row.completedAt) throw conflict('ABHA_FLOW_CLOSED', 'This ABHA journey has ended. Start again.')
      if (row.expiresAt <= new Date()) throw conflict('ABHA_FLOW_EXPIRED', 'This ABHA journey has expired. Start again.')
    }
    const state = row.state ? openJson<FlowState>(this.key, row.state) : { ...EMPTY }
    return { ...row, state }
  }

  private async save(flow: { id: string; version: number }, state: FlowState, step: string, extra: Record<string, unknown>) {
    const { count } = await this.prisma.abhaFlow.updateMany({
      where: { id: flow.id, version: flow.version },
      data: { step, state: sealJson(this.key, state), version: { increment: 1 }, ...extra },
    })
    if (!count) throw conflict('ABHA_FLOW_CHANGED', 'This ABHA journey moved on in another window. Reload it.')
    flow.version += 1
  }

  private async sendOtp(ctx: { orgId: string; userId: string | null }, state: FlowState) {
    const request = state.otp!
    const response = await this.abha.call({ orgId: ctx.orgId, actorUserId: ctx.userId, operation: request.operation, method: 'POST', path: request.path, body: request.body, headers: request.headers })
    const body = (response.body ?? {}) as { txnId?: unknown; message?: unknown }
    if (typeof body.txnId === 'string') state.txnId = body.txnId
    state.message = typeof body.message === 'string' ? body.message : null
    state.maskedMobile = maskedMobile(body.message) ?? state.maskedMobile
  }

  private async chooseAccount(ctx: { orgId: string; actorUserId: string | null }, state: FlowState, account: AbhaAccount) {
    const response = await this.abha.call({
      ...ctx, operation: 'abha.login.verify-user', method: 'POST', path: '/abha/api/v3/profile/login/verify/user',
      headers: { 'T-token': `Bearer ${state.loginToken}` },
      body: { ABHANumber: account.abhaNumber, txnId: state.txnId },
    })
    const token = (response.body as { token?: unknown } | null)?.token
    if (typeof token !== 'string') throw unprocessable('ABHA_NO_TOKEN', 'ABDM chose the account but returned no sign-in token.')
    state.userToken = token
    state.accounts = [account]
    await this.loadProfile(ctx, state, null)
  }

  private async loadProfile(ctx: { orgId: string; actorUserId: string | null }, state: FlowState, kind: AbhaFlowKind | null) {
    const address = kind === 'login_abha_address'
    const response = await this.abha.call({
      ...ctx, operation: address ? 'abha.address.profile' : 'abha.profile.read', method: 'GET',
      path: address ? '/abha/api/v3/phr/web/login/profile/abha-profile' : '/abha/api/v3/profile/account',
      headers: { 'X-token': `Bearer ${state.userToken}` },
    })
    const fresh = readProfile(response.body)
    // Keep what an earlier answer had and this one lacks (the profile call omits the address list, for example).
    const before = state.profile
    state.profile = before
      ? { ...before, ...Object.fromEntries(Object.entries(fresh).filter(([, value]) => value !== null && !(Array.isArray(value) && !value.length))), addresses: [...new Set([...fresh.addresses, ...before.addresses])] } as AbhaProfile
      : fresh
  }

  private async finishVerification(access: AccessContext, actor: FlowActor, flow: OpenFlow, state: FlowState) {
    if (!state.profile?.abhaNumber && flow.kind !== 'login_abha_address') throw unprocessable('ABHA_NO_PROFILE', 'ABDM verified the ABHA but returned no profile.')
    state.loginToken = null
    await this.save(flow, state, 'verified', { abhaNumber: state.profile?.abhaNumber ?? null, expiresAt: this.expiry() })
    await this.audit.record({ action: 'abha.verified', entityType: 'abha_flow', entityId: flow.id, orgId: access.orgId, actorUserId: actor.userId, details: { ...byPatient(actor), kind: flow.kind, abhaNumber: state.profile?.abhaNumber ?? null } }, null)
    return this.view(access, actor, flow.id)
  }

  private expiry() {
    return new Date(Date.now() + FLOW_MINUTES * 60_000)
  }

  // Ended and expired journeys keep their row (who, when, which ABHA) but lose their working state.
  async purge(now = new Date()) {
    await this.prisma.abhaFlow.updateMany({ where: { state: { not: null }, OR: [{ expiresAt: { lt: now } }, { completedAt: { lt: new Date(now.getTime() - FLOW_MINUTES * 60_000) } }] }, data: { state: null } })
  }
}
