import { Injectable, Logger } from '@nestjs/common'
import { createHash } from 'node:crypto'
import { badRequest, notFound, unauthorized } from '../../common/errors/app-error'
import { PrismaService } from '../../database/prisma.service'
import { GatewayService } from './gateway.service'
import { webhookSignatureValid } from './online-payments.logic'
import { OnlineRefundsService } from './online-refunds.service'
import type { RazorpayPayment, RazorpayRefund } from './razorpay.client'
import { SettlementService } from './settlement.service'

interface WebhookBody {
  event?: string
  payload?: { payment?: { entity?: RazorpayPayment }; refund?: { entity?: RazorpayRefund } }
}

// Razorpay's calls. Each one is checked against the clinic's webhook secret, and each event is applied once however
// often it is delivered. An error here answers 500, which makes Razorpay send the event again.
@Injectable()
export class RazorpayWebhooksService {
  private readonly logger = new Logger('RazorpayWebhooks')

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: GatewayService,
    private readonly settlement: SettlementService,
    private readonly refunds: OnlineRefundsService,
  ) {}

  async receive(token: string, rawBody: Buffer | undefined, headers: { signature?: string; eventId?: string }, payload: unknown) {
    const gateway = await this.gateway.byWebhookToken(token)
    if (!gateway) throw notFound()
    if (!rawBody || !headers.signature || !webhookSignatureValid(gateway.webhookSecret, rawBody, headers.signature)) {
      this.logger.warn({ orgId: gateway.orgId }, 'Razorpay webhook with a wrong signature')
      throw unauthorized('WEBHOOK_SIGNATURE_INVALID', 'Signature does not match.')
    }
    const { orgId } = gateway
    const body = payload as WebhookBody
    if (!body?.event) throw badRequest('WEBHOOK_INVALID', 'Not a Razorpay event.')
    const payment = body.payload?.payment?.entity
    const refund = body.payload?.refund?.entity
    const eventId = (headers.eventId || createHash('sha256').update(rawBody).digest('hex')).slice(0, 80)

    await this.prisma.razorpayWebhookEvent.createMany({ data: [{ orgId, eventId, type: body.event.slice(0, 60), subject: (refund?.id ?? payment?.id)?.slice(0, 40) }], skipDuplicates: true })
    const stored = await this.prisma.razorpayWebhookEvent.findUniqueOrThrow({ where: { orgId_eventId: { orgId, eventId } } })
    if (stored.processedAt) return { received: true, duplicate: true }

    // Applied under a lock on the transaction, so two deliveries running side by side are harmless too.
    if (body.event.startsWith('refund.')) {
      if (refund) await this.refunds.apply(orgId, refund, 'webhook')
    } else if (payment?.order_id) {
      const row = await this.prisma.onlinePayment.findFirst({ where: { orgId, razorpayOrderId: payment.order_id }, select: { id: true } })
      // Other sales on the same Razorpay account are not ours to record.
      if (row) await this.settlement.apply(row.id, payment, 'webhook')
    }
    await this.prisma.razorpayWebhookEvent.update({ where: { id: stored.id }, data: { processedAt: new Date() } })
    await this.gateway.webhookSeen(orgId)
    return { received: true, duplicate: false }
  }
}
