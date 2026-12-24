import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEMO_ACCOUNTS, DEMO_PRACTITIONER } from '../../src/modules/demo/demo-accounts'
import { seedDemoAccounts } from '../../src/modules/demo/demo-seed'
import { ROLE_TEMPLATES } from '../../src/modules/roles/role-templates'
import { createOwner, resetState, signIn, startApp, stopApp, TestContext } from './helpers'

let ctx: TestContext
let demoOrgId: string

// Each test reads the seeded clinic, so it is set up once: a remote Neon test branch makes per-test seeding slow.
beforeAll(async () => {
  ctx = await startApp([], { DEMO_ACCOUNTS: 'true' })
  await resetState(ctx)
  await seedDemoAccounts(ctx.prisma)
  // A second run must restore, not duplicate.
  demoOrgId = (await seedDemoAccounts(ctx.prisma)).orgId
})
afterAll(async () => {
  await stopApp(ctx)
})

const templateOf = (role: string) => ROLE_TEMPLATES.find((template) => template.name === role)!

describe('demo accounts', () => {
  it('lists the accounts and their passwords for the sign-in page', async () => {
    const res = await ctx.browser().get('/v1/auth/demo-accounts').expect(200)
    expect(res.body.data.map((account: { email: string; password: string }) => [account.email, account.password])).toEqual(
      DEMO_ACCOUNTS.map((account) => [account.email, account.password]),
    )
  })

  it('creates one clinic with one membership per account, even when seeded twice', async () => {
    expect(await ctx.prisma.organisation.count()).toBe(1)
    expect(await ctx.prisma.membership.count({ where: { orgId: demoOrgId } })).toBe(DEMO_ACCOUNTS.length)
    expect(await ctx.prisma.role.count({ where: { orgId: demoOrgId } })).toBe(ROLE_TEMPLATES.length)
  })

  it('signs every account in with exactly its role and that role’s permissions', async () => {
    for (const account of DEMO_ACCOUNTS) {
      const res = await signIn(ctx.browser(), account.email, account.password)
      expect(res.body.data.user).toMatchObject({ email: account.email, emailVerified: true })
      const [membership] = res.body.data.memberships
      expect(res.body.data.memberships).toHaveLength(1)
      expect(membership.organisation.id).toBe(demoOrgId)
      expect(membership.roles.map((role: { name: string }) => role.name)).toEqual([account.role])
      expect([...membership.permissions].sort()).toEqual([...templateOf(account.role).permissions].sort())
    }
  })

  it('opens only the modules each role grants', async () => {
    const gated = [
      ['/v1/patients', 'patients.view'],
      ['/v1/staff', 'staff.view'],
      ['/v1/leads', 'growth.view'],
    ] as const
    for (const account of DEMO_ACCOUNTS) {
      const browser = ctx.browser()
      await signIn(browser, account.email, account.password)
      for (const [path, permission] of gated) {
        const allowed = templateOf(account.role).permissions.includes(permission)
        await browser.get(path).set('X-Org-Id', demoOrgId).expect(allowed ? 200 : 403)
      }
    }
  })

  it('gives the doctor a bookable practitioner profile', async () => {
    const browser = ctx.browser()
    await signIn(browser, DEMO_PRACTITIONER.email, 'doctor1234')
    const day = await browser.get('/v1/dashboard/day').set('X-Org-Id', demoOrgId).expect(200)
    expect(day.body.data.me.practitionerId).toEqual(expect.any(String))
  })

  it('refuses to change a demo account password', async () => {
    const browser = ctx.browser()
    const owner = DEMO_ACCOUNTS[0]!
    await signIn(browser, owner.email, owner.password)
    const res = await browser.post('/v1/auth/password/change').send({ currentPassword: owner.password, newPassword: 'Changed2026x' }).expect(403)
    expect(res.body.error.code).toBe('DEMO_ACCOUNT')
  })

  it('keeps demo accounts out of other clinics and restores what testers changed', async () => {
    const { orgId } = await createOwner(ctx)
    const demo = ctx.browser()
    await signIn(demo, DEMO_ACCOUNTS[0]!.email, DEMO_ACCOUNTS[0]!.password)
    await demo.get('/v1/patients').set('X-Org-Id', orgId).expect(403)

    const reception = await ctx.prisma.user.findUniqueOrThrow({ where: { email: DEMO_ACCOUNTS[2]!.email } })
    await ctx.prisma.membership.updateMany({ where: { userId: reception.id }, data: { status: 'suspended' } })
    await ctx.prisma.user.update({ where: { id: reception.id }, data: { lockedUntil: new Date(Date.now() + 3_600_000) } })
    await seedDemoAccounts(ctx.prisma)
    const res = await signIn(ctx.browser(), reception.email, 'reception1234')
    expect(res.body.data.memberships).toHaveLength(1)
    expect(await ctx.prisma.membership.count({ where: { orgId, user: { email: { endsWith: '.example' } } } })).toBe(0)
  })
})
