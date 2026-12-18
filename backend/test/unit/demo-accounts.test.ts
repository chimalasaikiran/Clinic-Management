import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { createTestApp } from '../../src/app.factory'
import { loadEnv } from '../../src/config/env'
import { PrismaService } from '../../src/database/prisma.service'
import { DEMO_ACCOUNTS, DEMO_PRACTITIONER, isDemoEmail } from '../../src/modules/demo/demo-accounts'
import { ROLE_TEMPLATES } from '../../src/modules/roles/role-templates'

const baseEnv = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://app:secret@ep-example-pooler.eu-central-1.aws.neon.tech/neondb',
  CORS_ORIGINS: 'http://localhost:5173',
  APP_URL: 'http://localhost:5173',
  TOKEN_PEPPER: 'h'.repeat(40),
}

const noDatabase = { isReachable: async () => false, $disconnect: async () => undefined, onApplicationShutdown: async () => undefined }

async function getDemoAccounts(extra: Record<string, string>) {
  const app = await createTestApp(loadEnv({ ...baseEnv, ...extra }), [{ provide: PrismaService, useValue: noDatabase }])
  try {
    return await request(app.getHttpServer()).get('/v1/auth/demo-accounts')
  } finally {
    await app.close()
  }
}

describe('demo accounts', () => {
  it('gives each default role one account in the reserved demo domain', () => {
    expect(DEMO_ACCOUNTS.map((account) => account.role).sort()).toEqual(ROLE_TEMPLATES.map((template) => template.name).sort())
    expect(new Set(DEMO_ACCOUNTS.map((account) => account.email)).size).toBe(DEMO_ACCOUNTS.length)
    expect(DEMO_ACCOUNTS.every((account) => isDemoEmail(account.email))).toBe(true)
    expect(DEMO_ACCOUNTS.find((account) => account.email === DEMO_PRACTITIONER.email)).toMatchObject({ role: 'Clinician', password: 'doctor1234' })
    expect(DEMO_ACCOUNTS.map((account) => account.password)).toEqual([
      'owner1234', 'manager1234', 'reception1234', 'doctor1234', 'nurse1234', 'pharmacist1234', 'accounts1234', 'hr1234', 'growth1234',
    ])
  })

  it('tells demo addresses apart from real ones', () => {
    expect(isDemoEmail('OWNER@demo.clinicos.example')).toBe(true)
    expect(isDemoEmail('owner@clinicos.example')).toBe(false)
    expect(isDemoEmail('demo.clinicos.example@gmail.com')).toBe(false)
  })

  it('lists the accounts only when demo accounts are turned on', async () => {
    expect((await getDemoAccounts({})).status).toBe(404)
    expect((await getDemoAccounts({ DEMO_ACCOUNTS: 'false' })).status).toBe(404)

    const res = await getDemoAccounts({ DEMO_ACCOUNTS: 'true' })
    expect(res.status).toBe(200)
    expect(res.body.data).toHaveLength(DEMO_ACCOUNTS.length)
    expect(res.body.data[3]).toMatchObject({ email: 'doctor@demo.clinicos.example', password: 'doctor1234' })
  })
})
