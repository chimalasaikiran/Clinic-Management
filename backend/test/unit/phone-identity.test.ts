import { afterEach, describe, expect, it, vi } from 'vitest'

const auth = vi.hoisted(() => ({ verifyIdToken: vi.fn() }))
vi.mock('firebase-admin/app', () => ({ getApps: () => [], initializeApp: vi.fn(() => ({})) }))
vi.mock('firebase-admin/auth', () => ({ getAuth: () => auth }))

import { Logger } from '@nestjs/common'
import { initializeApp } from 'firebase-admin/app'
import { FirebasePhoneVerifier, PHONE_PROOF_MAX_AGE_MS, phoneIdentity, phoneIdentityProvider, UnconfiguredPhoneVerifier } from '../../src/common/firebase/phone-identity'
import { loadEnv } from '../../src/config/env'

const NOW = Date.parse('2026-11-30T10:00:00Z')
const token = (changes: Record<string, unknown> = {}) =>
  ({ phone_number: '+919876543210', auth_time: NOW / 1000 - 20, firebase: { sign_in_provider: 'phone' }, ...changes }) as never

const base = {
  DATABASE_URL: 'postgresql://app:secret@ep-example-pooler.eu-central-1.aws.neon.tech/neondb',
  CORS_ORIGINS: 'http://localhost:5173',
  APP_URL: 'http://localhost:5173',
  TOKEN_PEPPER: 'a'.repeat(40),
}
const production = {
  ...base,
  NODE_ENV: 'production',
  CORS_ORIGINS: 'https://app.example.com',
  APP_URL: 'https://app.example.com',
  COOKIE_SECURE: 'true',
  SMTP_URL: 'smtps://x',
  MAIL_FROM: 'ClinicOS <no-reply@example.com>',
}

describe('phone identity from a Firebase token', () => {
  it('takes the 10-digit mobile and the time the code was checked', () => {
    expect(phoneIdentity(token(), NOW)).toEqual({ mobile: '9876543210', verifiedAt: new Date(NOW - 20_000) })
  })

  it.each([
    ['another sign-in method, even with a phone number', { firebase: { sign_in_provider: 'password' } }],
    ['no sign-in method', { firebase: undefined }],
    ['no phone number', { phone_number: undefined }],
    ['a number outside India', { phone_number: '+16505553434' }],
    ['a number that is not an Indian mobile', { phone_number: '+911234567890' }],
    ['a longer number that starts like an Indian mobile', { phone_number: '+9198765432100' }],
    ['a proof older than allowed', { auth_time: (NOW - PHONE_PROOF_MAX_AGE_MS - 1000) / 1000 }],
    ['a proof from the future', { auth_time: NOW / 1000 + 120 }],
    ['no verification time', { auth_time: undefined }],
  ])('refuses %s', (_name, changes) => {
    expect(() => phoneIdentity(token(changes), NOW)).toThrow(expect.objectContaining({ code: 'PHONE_PROOF_INVALID' }))
  })
})

describe('FirebasePhoneVerifier', () => {
  afterEach(() => vi.restoreAllMocks())

  it('has the Firebase library check the token for the configured project', async () => {
    auth.verifyIdToken.mockResolvedValueOnce(token({ auth_time: Math.floor(Date.now() / 1000) }))
    await expect(new FirebasePhoneVerifier('clinic-test').verify('signed-token')).resolves.toMatchObject({ mobile: '9876543210' })
    expect(initializeApp).toHaveBeenCalledWith({ projectId: 'clinic-test' }, 'clinicos-clinic-test')
    expect(auth.verifyIdToken).toHaveBeenLastCalledWith('signed-token')
  })

  it('refuses a forged or expired token', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    for (const code of ['auth/argument-error', 'auth/id-token-expired']) {
      auth.verifyIdToken.mockRejectedValueOnce(Object.assign(new Error('bad token'), { code }))
      await expect(new FirebasePhoneVerifier('clinic-test').verify('t')).rejects.toMatchObject({ code: 'PHONE_PROOF_INVALID' })
    }
  })

  it('reports other failures as temporary, not as a bad code', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    auth.verifyIdToken.mockRejectedValueOnce(Object.assign(new Error('keys unreachable'), { code: 'auth/internal-error' }))
    await expect(new FirebasePhoneVerifier('clinic-test').verify('t')).rejects.toMatchObject({ code: 'PHONE_CHECK_UNAVAILABLE' })
  })
})

describe('phone sign-in configuration', () => {
  const choose = (values: Record<string, string>) => (phoneIdentityProvider as { useFactory: (env: ReturnType<typeof loadEnv>) => unknown }).useFactory(loadEnv(values))

  it('uses Firebase when a project is set, and says it is not set up otherwise', async () => {
    expect(choose({ ...base, FIREBASE_PROJECT_ID: 'clinic-test' })).toBeInstanceOf(FirebasePhoneVerifier)
    expect(choose(base)).toBeInstanceOf(UnconfiguredPhoneVerifier)
    await expect(new UnconfiguredPhoneVerifier().verify()).rejects.toMatchObject({ code: 'PHONE_SIGN_IN_NOT_CONFIGURED' })
  })

  it('rejects something that is not a project ID', () => {
    expect(() => loadEnv({ ...base, FIREBASE_PROJECT_ID: 'My Clinic' })).toThrow(/FIREBASE_PROJECT_ID/)
  })

  it('never allows the emulator in production, where it would accept unsigned tokens', () => {
    const emulator = { FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' }
    expect(loadEnv({ ...base, ...emulator }).FIREBASE_AUTH_EMULATOR_HOST).toBe('127.0.0.1:9099')
    expect(() => loadEnv({ ...production, ...emulator })).toThrow(/FIREBASE_AUTH_EMULATOR_HOST/)
    expect(loadEnv(production).NODE_ENV).toBe('production')
  })
})
