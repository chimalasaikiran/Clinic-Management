import { Logger, Provider } from '@nestjs/common'
import { getApps, initializeApp } from 'firebase-admin/app'
import { DecodedIdToken, getAuth } from 'firebase-admin/auth'
import { ENV, Env } from '../../config/env'
import { AppError, badRequest } from '../errors/app-error'

// How long after Firebase checked the SMS code the app may still use that proof to sign in here. A Firebase ID token
// stays valid for an hour; this keeps an old one from starting new sessions.
export const PHONE_PROOF_MAX_AGE_MS = 5 * 60_000
// Allowance for Google's clock and ours differing.
const CLOCK_SKEW_MS = 60_000

export type PhoneIdentity = {
  // The 10-digit Indian mobile number Firebase verified.
  mobile: string
  // When the person entered the code (or Android verified the SMS for them).
  verifiedAt: Date
}

const invalidProof = () => badRequest('PHONE_PROOF_INVALID', 'Your phone verification is no longer valid. Request a new code.')
const unavailable = () => new AppError(503, 'PHONE_CHECK_UNAVAILABLE', 'We could not check your phone verification right now. Please try again shortly.')

// What a Firebase ID token must say before it counts as proof that the caller holds a phone number.
export function phoneIdentity(token: DecodedIdToken, now = Date.now()): PhoneIdentity {
  // Only a phone sign-in proves the number: another provider could carry a phone_number linked long ago.
  if (token.firebase?.sign_in_provider !== 'phone') throw invalidProof()
  const mobile = /^\+91([6-9]\d{9})$/.exec(token.phone_number ?? '')?.[1]
  if (!mobile) throw invalidProof()
  const verifiedAt = token.auth_time * 1000
  if (!Number.isFinite(verifiedAt) || now - verifiedAt > PHONE_PROOF_MAX_AGE_MS || verifiedAt - now > CLOCK_SKEW_MS) throw invalidProof()
  return { mobile, verifiedAt: new Date(verifiedAt) }
}

// Firebase sends and checks the SMS code inside the app. The API only checks the signed token that results.
export abstract class PhoneIdentityVerifier {
  abstract verify(idToken: string): Promise<PhoneIdentity>
}

// Checking a token needs only the project id and Google's public keys, so no service-account secret is stored.
export class FirebasePhoneVerifier extends PhoneIdentityVerifier {
  private readonly logger = new Logger('Firebase')

  constructor(private readonly projectId: string) {
    super()
  }

  async verify(idToken: string) {
    let token: DecodedIdToken
    try {
      const name = `clinicos-${this.projectId}`
      const app = getApps().find((existing) => existing.name === name) ?? initializeApp({ projectId: this.projectId }, name)
      token = await getAuth(app).verifyIdToken(idToken)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'auth/argument-error' || code === 'auth/id-token-expired') {
        this.logger.warn(`Refused a Firebase token (${code}): ${(error as Error).message.slice(0, 200)}`)
        throw invalidProof()
      }
      this.logger.error({ err: error }, 'Firebase tokens could not be checked')
      throw unavailable()
    }
    return phoneIdentity(token)
  }
}

export class UnconfiguredPhoneVerifier extends PhoneIdentityVerifier {
  async verify(): Promise<PhoneIdentity> {
    throw new AppError(503, 'PHONE_SIGN_IN_NOT_CONFIGURED', 'Sign-in by phone is not set up yet. Please contact the clinic.')
  }
}

export const phoneIdentityProvider: Provider = {
  provide: PhoneIdentityVerifier,
  inject: [ENV],
  useFactory: (env: Env): PhoneIdentityVerifier => (env.FIREBASE_PROJECT_ID ? new FirebasePhoneVerifier(env.FIREBASE_PROJECT_ID) : new UnconfiguredPhoneVerifier()),
}
