import { Inject, Injectable } from '@nestjs/common'
import { generateToken, keyedHash } from '../../common/utils/crypto'
import { ENV, Env } from '../../config/env'
import { PrismaService, Tx } from '../../database/prisma.service'

// How long a verified new number has to finish creating its account.
const TICKET_TTL_MS = 30 * 60_000

// For a verified number without an account: a single-use ticket that proves the number during registration.
@Injectable()
export class PatientRegistrationTickets {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async issue(mobile: string) {
    const token = generateToken()
    await this.prisma.patientRegistrationTicket.create({ data: { mobile, ticketHash: this.hash(token), expiresAt: new Date(Date.now() + TICKET_TTL_MS) } })
    return token
  }

  // Claims the ticket inside the registration transaction, so it creates at most one account.
  async claim(token: string, tx: Tx) {
    const ticketHash = this.hash(token)
    const row = await tx.patientRegistrationTicket.findUnique({ where: { ticketHash }, select: { mobile: true, expiresAt: true } })
    if (!row || row.expiresAt.getTime() <= Date.now()) return null
    const { count } = await tx.patientRegistrationTicket.deleteMany({ where: { ticketHash } })
    return count === 1 ? row.mobile : null
  }

  prune(before: Date) {
    return this.prisma.patientRegistrationTicket.deleteMany({ where: { expiresAt: { lt: before } } })
  }

  private hash(token: string) {
    return keyedHash(this.env.TOKEN_PEPPER, `patient-ticket:${token}`)
  }
}
