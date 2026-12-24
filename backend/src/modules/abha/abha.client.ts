import { constants, createPublicKey, KeyObject, publicEncrypt } from 'node:crypto'
import { randomUUID } from 'node:crypto'
import { Injectable } from '@nestjs/common'
import { AbdmError } from '../abdm/abdm.logic'
import { AbdmGateway, GatewayRequest, GatewayResponse } from '../abdm/gateway.client'
import { AbdmTransactionsService } from '../abdm/transactions.service'

// The algorithm the M1 certificate names today. Anything else is refused rather than guessed at.
const SUPPORTED_ALGORITHM = 'RSA/ECB/OAEPWithSHA-1AndMGF1Padding'
// The certificate is cached with a validity window, so a rotation recovers on its own.
const CERTIFICATE_TTL_MS = 60 * 60_000

export interface AbhaCall extends Omit<GatewayRequest, 'host'> {
  // Shown in the exchange log, for example "abha.enrol.request-otp". Bodies are never logged.
  operation: string
  orgId: string
  actorUserId: string | null
}

// Calls to the ABHA service (M1). They take the gateway session token, plus a user token (X-token) once the person has
// signed in to their ABHA. Each call is recorded in the exchange log by operation and outcome, never by body: M1 bodies
// carry identity data.
@Injectable()
export class AbhaClient {
  private certificate: { key: KeyObject; expiresAt: number } | null = null
  private pending: Promise<KeyObject> | null = null

  constructor(
    private readonly gateway: AbdmGateway,
    private readonly transactions: AbdmTransactionsService,
  ) {}

  get available() {
    const s = this.gateway.settings
    return Boolean(s.configured && s.key && s.abhaUrl)
  }

  // RSA-encrypts an Aadhaar number, mobile number, ABHA number, index or OTP with ABDM's public key. The plain value
  // exists only in this process for the length of the call and is never logged.
  async encrypt(value: string): Promise<string> {
    const key = await this.publicKey()
    return publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, Buffer.from(value, 'utf8')).toString('base64')
  }

  async call(request: AbhaCall): Promise<GatewayResponse> {
    const { operation, orgId, actorUserId, ...rest } = request
    const requestId = rest.requestId ?? randomUUID()
    try {
      const response = await this.gateway.send({ ...rest, host: 'abha', requestId })
      await this.log(request, requestId, true, response.status)
      return response
    } catch (error) {
      if (error instanceof AbdmError) {
        if (error.kind === 'auth' && error.code === '900901') this.gateway.invalidate()
        await this.log(request, requestId, false, error.httpStatus, error.code, error.message)
      }
      throw error
    }
  }

  private async log(request: AbhaCall, requestId: string, ok: boolean, httpStatus: number | null, errorCode?: string, errorMessage?: string) {
    await this.transactions.record({
      orgId: request.orgId,
      operation: request.operation,
      method: request.method,
      path: request.path,
      requestId,
      ok,
      httpStatus,
      errorCode: errorCode ?? null,
      errorMessage: errorMessage ?? null,
      createdById: request.actorUserId,
    })
  }

  // GET /abha/api/v3/profile/public/certificate → { publicKey: base64 DER (no PEM armour), encryptionAlgorithm }.
  private async publicKey(now = Date.now()): Promise<KeyObject> {
    if (this.certificate && this.certificate.expiresAt > now) return this.certificate.key
    this.pending ??= this.fetchCertificate().finally(() => {
      this.pending = null
    })
    return this.pending
  }

  private async fetchCertificate(): Promise<KeyObject> {
    const response = await this.gateway.send({ host: 'abha', method: 'GET', path: '/abha/api/v3/profile/public/certificate' })
    const body = (response.body ?? {}) as { publicKey?: unknown; encryptionAlgorithm?: unknown }
    if (body.encryptionAlgorithm !== SUPPORTED_ALGORITHM) {
      throw new AbdmError('rejected', 'ABHA_ALGORITHM_UNSUPPORTED', `ABDM asks for ${String(body.encryptionAlgorithm ?? 'an unnamed algorithm')}, which Clinic OS does not support. Nothing was sent.`)
    }
    if (typeof body.publicKey !== 'string' || !body.publicKey.trim()) throw new AbdmError('rejected', 'ABHA_CERTIFICATE_MISSING', 'ABDM returned no public key.')
    const key = createPublicKey({ key: Buffer.from(body.publicKey.replace(/\s/g, ''), 'base64'), format: 'der', type: 'spki' })
    this.certificate = { key, expiresAt: Date.now() + CERTIFICATE_TTL_MS }
    return key
  }
}
