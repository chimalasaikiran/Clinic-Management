import type { PrismaService, Tx } from '../../database/prisma.service'
import { PasswordService } from '../auth/password.service'
import { OrganisationsRepository } from '../organisations/organisations.repository'
import { ROLE_TEMPLATES } from '../roles/role-templates'
import { DEMO_ACCOUNTS, DEMO_CLINIC, DEMO_PRACTITIONER } from './demo-accounts'

// Creates the demo clinic and its accounts, or puts them back as defined: testers share these accounts and may have
// changed roles, statuses or permissions, so every run restores the password, the role of each account and the
// permissions of the default roles. Nothing outside the demo clinic is touched.
export async function seedDemoAccounts(prisma: PrismaService) {
  const organisations = new OrganisationsRepository(prisma)
  const passwords = new PasswordService()
  // Hashed before the transaction, which then stays short.
  const hashes = new Map(await Promise.all(DEMO_ACCOUNTS.map(async (account) => [account.email, await passwords.hash(account.password)] as const)))

  return prisma.$transaction(
    async (tx) => {
      const userIds = new Map<string, string>()
      for (const account of DEMO_ACCOUNTS) userIds.set(account.email, await upsertUser(tx, account.email, account.fullName, hashes.get(account.email)!))
      const ownerId = userIds.get(DEMO_ACCOUNTS[0]!.email)!

      let org = await tx.organisation.findFirst({ where: { displayName: DEMO_CLINIC.displayName, createdById: ownerId }, select: { id: true } })
      if (!org) org = await organisations.createWithMainBranch(tx, DEMO_CLINIC, ownerId)
      const orgId = org.id
      const branch = await tx.branch.findFirstOrThrow({ where: { orgId, isPrimary: true }, select: { id: true } })

      const roleIds = await restoreRoles(tx, organisations, orgId, branch.id, ownerId)

      for (const account of DEMO_ACCOUNTS) {
        const userId = userIds.get(account.email)!
        const membership = await tx.membership.upsert({
          where: { orgId_userId: { orgId, userId } },
          create: { orgId, userId, status: 'active' },
          update: { status: 'active', version: { increment: 1 } },
          select: { id: true },
        })
        await tx.membershipRole.deleteMany({ where: { membershipId: membership.id } })
        await tx.membershipRole.create({ data: { membershipId: membership.id, roleId: roleIds.get(account.role)! } })
        if (account.email === DEMO_PRACTITIONER.email) await restorePractitioner(tx, orgId, membership.id, branch.id)
      }

      return { orgId, accounts: DEMO_ACCOUNTS.length }
    },
    { timeout: 120_000 },
  )
}

async function upsertUser(tx: Tx, email: string, fullName: string, passwordHash: string) {
  const now = new Date()
  const user = await tx.user.upsert({
    where: { email },
    create: { email, fullName, passwordHash, emailVerifiedAt: now },
    update: { fullName, passwordHash, status: 'active', failedLoginCount: 0, lockedUntil: null, passwordChangedAt: now },
    select: { id: true, emailVerifiedAt: true },
  })
  if (!user.emailVerifiedAt) await tx.user.update({ where: { id: user.id }, data: { emailVerifiedAt: now } })
  // The password may have changed, so sessions opened with the old one end.
  await tx.session.deleteMany({ where: { userId: user.id } })
  return user.id
}

// Every default role exists, is active and grants exactly its template's permissions.
async function restoreRoles(tx: Tx, organisations: OrganisationsRepository, orgId: string, branchId: string, ownerId: string) {
  const existing = await tx.role.findMany({ where: { orgId, name: { in: ROLE_TEMPLATES.map((template) => template.name) } }, select: { id: true, name: true } })
  const roleIds = new Map(existing.map((role) => [role.name, role.id]))
  const missing = ROLE_TEMPLATES.filter((template) => !roleIds.has(template.name))
  if (missing.length) {
    const created = await organisations.createRolesFromTemplates(tx, orgId, branchId, missing, ownerId)
    created.forEach((id, name) => roleIds.set(name, id))
  }

  const ids = [...roleIds.values()]
  await tx.role.updateMany({ where: { id: { in: ids } }, data: { status: 'active', updatedById: ownerId } })
  await tx.rolePermission.deleteMany({ where: { roleId: { in: ids } } })
  await tx.rolePermission.createMany({
    data: ROLE_TEMPLATES.flatMap((template) => template.permissions.map((permission) => ({ roleId: roleIds.get(template.name)!, permission }))),
  })
  await tx.roleBranch.createMany({
    data: ROLE_TEMPLATES.filter((template) => template.scope === 'branch').map((template) => ({ roleId: roleIds.get(template.name)!, branchId })),
    skipDuplicates: true,
  })
  return roleIds
}

async function restorePractitioner(tx: Tx, orgId: string, membershipId: string, branchId: string) {
  const { displayName, specialty, department, slotMinutes, weekdays, startMinute, endMinute } = DEMO_PRACTITIONER
  const practitioner = await tx.practitioner.upsert({
    where: { membershipId },
    create: { orgId, membershipId, displayName, specialty, department, slotMinutes, status: 'active' },
    update: { displayName, specialty, department, slotMinutes, status: 'active', version: { increment: 1 } },
    select: { id: true },
  })
  await tx.practitionerAvailability.deleteMany({ where: { practitionerId: practitioner.id } })
  await tx.practitionerAvailability.createMany({
    data: weekdays.map((weekday) => ({ practitionerId: practitioner.id, branchId, weekday, startMinute, endMinute })),
  })
}
