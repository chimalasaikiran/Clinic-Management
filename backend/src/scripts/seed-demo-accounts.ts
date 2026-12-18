import 'reflect-metadata'
import { loadEnv } from '../config/env'
import { PrismaService } from '../database/prisma.service'
import { DEMO_ACCOUNTS } from '../modules/demo/demo-accounts'
import { seedDemoAccounts } from '../modules/demo/demo-seed'

// npm run demo:seed — creates or restores the demo clinic and its accounts in the database DATABASE_URL points at.
async function main() {
  const env = loadEnv()
  const prisma = new PrismaService(env)
  try {
    const { orgId } = await seedDemoAccounts(prisma)
    console.log(`Demo clinic ${orgId} is ready with ${DEMO_ACCOUNTS.length} accounts:`)
    for (const account of DEMO_ACCOUNTS) console.log(`  ${account.role.padEnd(26)} ${account.email.padEnd(38)} ${account.password}`)
  } finally {
    await prisma.$disconnect()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
