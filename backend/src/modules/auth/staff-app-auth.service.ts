import { Inject, Injectable } from '@nestjs/common'
import { z } from 'zod'
import { AuditService } from '../../common/audit/audit.service'
import { badRequest, conflict, forbidden, tooManyRequests, unauthorized } from '../../common/errors/app-error'
import { RateLimitService } from '../../common/security/rate-limit.service'
import { PhoneIdentityVerifier } from '../../common/firebase/phone-identity'
import { generateToken, keyedHash } from '../../common/utils/crypto'
import type { ClientInfo } from '../../common/utils/request'
import { firebaseIdToken, indianMobile } from '../../common/validation/validation'
import { ENV, Env } from '../../config/env'
import { PrismaService } from '../../database/prisma.service'
import { UsersRepository } from '../users/users.repository'
import { AuthService } from './auth.service'
import { LOGIN_LOCK } from './auth.limits'
import { PasswordService } from './password.service'
import { SessionService } from './session.service'

// How long the person has, after their password, to receive the SMS and enter the code.
const CHALLENGE_TTL_MS = 10 * 60_000
// The phone proof must come after the password step; this allows for the two clocks differing.
const CLOCK_SKEW_MS = 60_000

const MINUTE = 60
export const STAFF_APP_LIMITS = {
  loginIp: { name: 'staff-app-login:ip', max: 30, windowSeconds: 15 * MINUTE },
  loginMobile: { name: 'staff-app-login:mobile', max: 10, windowSeconds: 15 * MINUTE },
  verifyIp: { name: 'staff-app-verify:ip', max: 30, windowSeconds: 15 * MINUTE },
}

const deviceName = z.string().trim().min(1).max(120).catch('Phone')
export const staffAppLoginSchema = z.object({ mobile: indianMobile, password: z.string().min(1, 'Enter your password.').max(200), deviceName })
export const staffAppVerifySchema = z.object({ ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Start signing in again.'), idToken: firebaseIdToken })

const invalidCredentials = () => unauthorized('INVALID_CREDENTIALS', 'Mobile number or password is incorrect.')
const signInExpired = () => badRequest('SIGN_IN_EXPIRED', 'This sign-in has expired. Request a new code.')

export const maskMobile = (mobile: string) => `${mobile.slice(0, 2)}••••••${mobile.slice(-2)}`

// Signing in to the staff app: the mobile on the person's staff record and their password, then proof from Firebase
// that the person received an SMS code on that mobile. Only then is an app session (a bearer token, never a cookie)
// issued.
@Injectable()
export class StaffAppAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersRepository,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly auth: AuthService,
    private readonly phones: PhoneIdentityVerifier,
    private readonly limits: RateLimitService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  // The account behind a staff mobile. Staff records are per clinic, so one person may appear several times; two
  // different accounts on one number cannot be told apart and are refused.
  private async userForMobile(mobile: string) {
    const rows = await this.prisma.staffMember.findMany({
      where: { mobile, status: 'active', membership: { status: 'active', organisation: { status: { not: 'suspended' } } } },
      select: { membership: { select: { userId: true } } },
    })
    const ids = [...new Set(rows.map((row) => row.membership!.userId))]
    if (ids.length > 1) throw conflict('MOBILE_SHARED', 'This mobile number is on more than one staff account. Ask your clinic administrator to correct the staff records.')
    return ids[0] ? this.users.findById(ids[0]) : null
  }

  async login(input: z.infer<typeof staffAppLoginSchema>, client: ClientInfo) {
    await this.limits.consumeAll([
      [STAFF_APP_LIMITS.loginIp, client.ip],
      [STAFF_APP_LIMITS.loginMobile, input.mobile],
    ])
    const user = await this.userForMobile(input.mobile)
    if (!user) {
      await this.passwords.verifyAgainstDummy(input.password)
      throw invalidCredentials()
    }
    if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) throw tooManyRequests((user.lockedUntil.getTime() - Date.now()) / 1000)
    if (!(await this.passwords.verify(user.passwordHash, input.password))) {
      const failures = await this.users.recordFailedLogin(user.id)
      if (failures >= LOGIN_LOCK.failures) await this.users.lock(user.id, new Date(Date.now() + LOGIN_LOCK.minutes * 60_000))
      await this.audit.record({ action: 'auth.app_sign_in_failed', entityType: 'user', entityId: user.id }, client)
      throw invalidCredentials()
    }
    if (user.status !== 'active') throw forbidden('ACCOUNT_DISABLED', 'This account is disabled. Contact your clinic administrator.')
    if (!user.emailVerifiedAt) throw forbidden('EMAIL_NOT_VERIFIED', 'Verify your email address in the ClinicOS admin panel first.')

    const ticket = generateToken()
    await this.prisma.transaction(async (tx) => {
      // A new sign-in replaces any earlier unfinished one for this person.
      await tx.staffAppChallenge.updateMany({ where: { userId: user.id, consumedAt: null }, data: { consumedAt: new Date() } })
      await tx.staffAppChallenge.create({
        data: { userId: user.id, mobile: input.mobile, ticketHash: this.ticketHash(ticket), deviceName: input.deviceName, expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS) },
      })
    })
    return { ticket, sentTo: maskMobile(input.mobile), expiresInSeconds: CHALLENGE_TTL_MS / 1000 }
  }

  async verify(input: z.infer<typeof staffAppVerifySchema>, client: ClientInfo) {
    await this.limits.consume(STAFF_APP_LIMITS.verifyIp, client.ip ?? 'unknown')
    const proof = await this.phones.verify(input.idToken)
    const ticketHash = this.ticketHash(input.ticket)
    const session = await this.prisma.transaction(async (tx) => {
      // Locks the challenge so two requests at once cannot both start a session from it.
      const rows = await tx.$queryRaw<Array<{ id: string }>>`select id from staff_app_challenges where ticket_hash = ${ticketHash} for update`
      const challenge = rows[0] ? await tx.staffAppChallenge.findUnique({ where: { id: rows[0].id } }) : null
      if (!challenge || challenge.consumedAt || challenge.expiresAt.getTime() <= Date.now()) return null
      // The proof must be for this person's staff mobile, and newer than their password step.
      if (proof.mobile !== challenge.mobile || proof.verifiedAt.getTime() < challenge.createdAt.getTime() - CLOCK_SKEW_MS) return null
      await tx.staffAppChallenge.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } })
      const user = await tx.user.findUniqueOrThrow({ where: { id: challenge.userId }, select: { id: true, status: true } })
      if (user.status !== 'active') throw forbidden('ACCOUNT_DISABLED', 'This account is disabled. Contact your clinic administrator.')
      await this.users.recordSuccessfulLogin(user.id, tx)
      const started = await this.sessions.start(user.id, client, tx, { deviceName: challenge.deviceName })
      await this.audit.record({ action: 'auth.app_signed_in', entityType: 'user', entityId: user.id, actorUserId: user.id, details: { sessionId: started.sessionId, device: challenge.deviceName } }, client, tx)
      return { ...started, userId: user.id }
    })
    if (!session) throw signInExpired()
    return { token: session.token, expiresAt: session.expiresAt.toISOString(), ...(await this.auth.sessionPayload(session.userId)) }
  }

  private ticketHash(ticket: string) {
    return keyedHash(this.env.TOKEN_PEPPER, `staff-app-ticket:${ticket}`)
  }
}
