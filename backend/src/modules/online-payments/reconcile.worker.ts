import { Inject, Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'
import { ENV, Env } from '../../config/env'
import { PrismaService } from '../../database/prisma.service'
import { OnlineRefundsService } from './online-refunds.service'
import { SettlementService } from './settlement.service'

const POLL_MS = 30_000
const BATCH = 20
// A claimed row is looked at again after this long even if the process that claimed it stopped.
const CLAIM_MS = 2 * 60_000

// Finishes what the app or a webhook did not: asks Razorpay about unpaid transactions and open refunds, and frees the
// slots of bookings nobody paid for. Rows are claimed with SKIP LOCKED, so several API instances can run it.
@Injectable()
export class ReconcileWorker implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('PaymentReconciliation')
  private timer: NodeJS.Timeout | null = null
  private running = false

  constructor(
    private readonly prisma: PrismaService,
    private readonly settlement: SettlementService,
    private readonly refunds: OnlineRefundsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  onModuleInit() {
    if (!this.env.RAZORPAY_WORKER) return
    this.timer = setInterval(() => void this.tick(), POLL_MS)
    this.timer.unref()
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer)
  }

  private async tick() {
    if (this.running) return
    this.running = true
    try {
      await this.runOnce()
    } catch (error) {
      this.logger.error({ err: error }, 'Payment reconciliation failed')
    } finally {
      this.running = false
    }
  }

  // Looks at everything due; resolves to how many rows it handled.
  async runOnce(now = new Date()): Promise<number> {
    const claim = new Date(now.getTime() + CLAIM_MS)
    const payments = await this.prisma.$queryRaw<Array<{ id: string }>>`
      update online_payments set next_check_at = ${claim}
      where id in (select id from online_payments where next_check_at <= ${now} and status <> 'paid' order by next_check_at limit ${BATCH} for update skip locked)
      returning id`
    const refunds = await this.prisma.$queryRaw<Array<{ id: string }>>`
      update online_refunds set next_check_at = ${claim}
      where id in (select id from online_refunds where next_check_at <= ${now} and status in ('requested', 'pending') order by next_check_at limit ${BATCH} for update skip locked)
      returning id`
    for (const { id } of payments) await this.each(id, () => this.settlement.reconcile(id, now))
    for (const { id } of refunds) await this.each(id, () => this.refunds.send(id, now))
    return payments.length + refunds.length
  }

  // One bad row must not stop the rest.
  private async each(id: string, work: () => Promise<unknown>) {
    try {
      await work()
    } catch (error) {
      this.logger.error({ err: error, id }, 'Could not reconcile a payment or refund')
    }
  }
}
