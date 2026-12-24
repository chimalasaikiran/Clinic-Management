import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'
import { PrismaService } from '../../database/prisma.service'
import { AbdmGateway } from '../abdm/gateway.client'
import { NhcxMessagesService } from './messages.service'
import { NhcxClient } from './nhcx.client'

const POLL_MS = 3_000
const BATCH = 10
// A message left "sending" this long belonged to a process that stopped mid-call: whether NHCX got it is unknown.
const STUCK_MS = 10 * 60_000
const PURGE_EVERY_MS = 60 * 60_000

// Sends queued NHCX messages and acts on received ones. Rows are claimed with FOR UPDATE SKIP LOCKED, so several API
// instances can run it. Runs with the ABDM worker setting (ABDM_WORKER); the tests call runOnce themselves.
@Injectable()
export class NhcxWorker implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('NhcxWorker')
  private timer: NodeJS.Timeout | null = null
  private running = false
  private lastPurge = 0

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
    private readonly client: NhcxClient,
    private readonly messages: NhcxMessagesService,
  ) {}

  onModuleInit() {
    if (!this.gateway.settings.workerEnabled || !this.client.configured) return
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
      if (Date.now() - this.lastPurge > PURGE_EVERY_MS) {
        await this.purge()
        this.lastPurge = Date.now()
      }
    } catch (error) {
      this.logger.error({ err: error }, 'NHCX worker run failed')
    } finally {
      this.running = false
    }
  }

  async runOnce(now = new Date()) {
    const stuckBefore = new Date(now.getTime() - STUCK_MS)
    await this.prisma.$executeRaw`
      update nhcx_messages set status = 'unknown', error_code = 'INTERRUPTED',
        error_message = 'Sending was interrupted; NHCX may or may not have received this message.', updated_at = now()
      where direction = 'outgoing' and status = 'sending' and next_attempt_at < ${stuckBefore}`
    const sending = await this.prisma.$queryRaw<Array<{ id: string }>>`
      update nhcx_messages set status = 'sending', attempts = attempts + 1, next_attempt_at = now(), updated_at = now()
      where id in (
        select id from nhcx_messages where direction = 'outgoing' and status = 'queued' and next_attempt_at <= now()
        order by next_attempt_at limit ${BATCH} for update skip locked
      )
      returning id`
    for (const { id } of sending) await this.messages.deliver(id)

    await this.prisma.$executeRaw`
      update nhcx_messages set claimed_at = null
      where direction = 'incoming' and status = 'received' and claimed_at < ${stuckBefore}`
    const received = await this.prisma.$queryRaw<Array<{ id: string }>>`
      update nhcx_messages set claimed_at = now(), updated_at = now()
      where id in (
        select id from nhcx_messages where direction = 'incoming' and status = 'received' and claimed_at is null
        order by created_at limit ${BATCH} for update skip locked
      )
      returning id`
    for (const { id } of received) await this.messages.process(id)
    return { sent: sending.length, received: received.length }
  }

  // Payloads carry personal and claim data; they are cleared once settled and older than the ABDM retention period.
  async purge(now = new Date()) {
    const before = new Date(now.getTime() - this.gateway.settings.retentionDays * 24 * 60 * 60_000)
    await this.prisma.nhcxMessage.updateMany({
      where: { payload: { not: null }, status: { in: ['accepted', 'failed', 'unknown', 'processed', 'unhandled'] }, updatedAt: { lt: before } },
      data: { payload: null },
    })
  }
}
