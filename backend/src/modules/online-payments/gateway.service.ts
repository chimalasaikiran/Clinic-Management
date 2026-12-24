import { Inject, Injectable } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, unprocessable } from '../../common/errors/app-error'
import { generateToken } from '../../common/utils/crypto'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { ENV, Env } from '../../config/env'
import { PrismaService } from '../../database/prisma.service'
import type { PaymentGateway } from '../../generated/prisma/client'
import { openSecret, sealSecret } from '../messaging/channel-secrets'
import { ProviderError } from '../messaging/providers'
import { isLiveKey } from './online-payments.logic'
import type { GatewayInput } from './online-payments.schemas'
import { RAZORPAY, RazorpayClient, RazorpayKeys } from './razorpay.client'

export interface GatewayCredentials extends RazorpayKeys {
  live: boolean
}

// Each organisation's own Razorpay account. The key secret and webhook secret are encrypted here and never returned.
@Injectable()
export class GatewayService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(RAZORPAY) private readonly razorpay: RazorpayClient,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private get key() {
    return this.env.MESSAGING_SECRET_KEY ? Buffer.from(this.env.MESSAGING_SECRET_KEY, 'base64') : null
  }

  async get(orgId: string) {
    const row = await this.prisma.paymentGateway.findUnique({ where: { orgId } })
    const secrets = this.open(row)
    return {
      status: row?.status ?? 'not_connected',
      enabled: row?.enabled ?? false,
      keyId: row?.keyId ?? null,
      live: row?.keyId ? isLiveKey(row.keyId) : null,
      // Which secrets are saved, never their values.
      saved: { keySecret: Boolean(secrets.keySecret), webhookSecret: Boolean(secrets.webhookSecret) },
      webhookUrl: row && this.env.PUBLIC_API_URL ? `${this.env.PUBLIC_API_URL.replace(/\/$/, '')}/v1/webhooks/razorpay/${row.webhookToken}` : null,
      webhookSeenAt: row?.webhookSeenAt ?? null,
      verifiedAt: row?.verifiedAt ?? null,
      lastError: row?.lastError ?? null,
      encryptionReady: Boolean(this.key),
      liveAllowed: this.env.RAZORPAY_LIVE_MODE,
      version: row?.version ?? 0,
    }
  }

  // Saves the keys (a secret left blank is kept) and checks them with Razorpay. A failed check is saved too, with the
  // reason, but online payment stays off until the keys work.
  async save(access: AccessContext, input: GatewayInput, actorUserId: string, client: ClientInfo) {
    const key = this.key
    if (!key) throw unprocessable('MESSAGING_KEY_MISSING', 'Set MESSAGING_SECRET_KEY on the server before connecting Razorpay (see README, Online payments).')
    const live = isLiveKey(input.keyId)
    if (live && !this.env.RAZORPAY_LIVE_MODE) throw unprocessable('LIVE_MODE_OFF', 'Live keys are switched off on this server. Test with rzp_test_ keys first, then set RAZORPAY_LIVE_MODE=true.')

    const { orgId } = access
    const existing = await this.prisma.paymentGateway.findUnique({ where: { orgId } })
    if ((existing?.version ?? 0) !== input.version) throw changed()
    const previous = this.open(existing)
    // A secret belongs to its key ID, so a new key ID needs its own secret.
    const keySecret = input.keySecret ?? (existing?.keyId === input.keyId ? previous.keySecret : undefined)
    const webhookSecret = input.webhookSecret ?? previous.webhookSecret
    if (!keySecret) throw unprocessable('KEY_SECRET_REQUIRED', 'Enter the key secret that belongs to this key ID.')
    if (input.enabled && !webhookSecret) throw unprocessable('WEBHOOK_SECRET_REQUIRED', 'Enter the webhook secret before offering online payment.')
    if (existing?.keyId && existing.keyId !== input.keyId) await this.assertIdle(orgId)

    let lastError: string | null = null
    try {
      await this.razorpay.verify({ keyId: input.keyId, keySecret })
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      lastError = error.message.slice(0, 500)
    }
    const data = {
      keyId: input.keyId,
      secret: sealSecret(key, { keySecret, ...(webhookSecret && { webhookSecret }) }),
      status: lastError ? ('error' as const) : ('connected' as const),
      enabled: input.enabled && !lastError,
      verifiedAt: lastError ? (existing?.verifiedAt ?? null) : new Date(),
      lastError,
      updatedById: actorUserId,
    }
    await this.prisma.transaction(async (tx) => {
      if (existing) {
        const { count } = await tx.paymentGateway.updateMany({ where: { orgId, version: input.version }, data: { ...data, version: { increment: 1 } } })
        if (!count) throw changed()
      } else {
        await tx.paymentGateway.create({ data: { ...data, orgId, webhookToken: generateToken() } })
      }
      await this.audit.record({ action: 'payment_gateway.saved', entityType: 'payment_gateway', orgId, actorUserId, details: { keyId: input.keyId, enabled: data.enabled, status: data.status } }, client, tx)
    })
    return this.get(orgId)
  }

  async disconnect(access: AccessContext, version: number, actorUserId: string, client: ClientInfo) {
    const { orgId } = access
    await this.assertIdle(orgId)
    await this.prisma.transaction(async (tx) => {
      const { count } = await tx.paymentGateway.updateMany({
        where: { orgId, version },
        data: { keyId: null, secret: null, status: 'not_connected', enabled: false, verifiedAt: null, lastError: null, updatedById: actorUserId, version: { increment: 1 } },
      })
      if (!count) throw changed()
      await this.audit.record({ action: 'payment_gateway.disconnected', entityType: 'payment_gateway', orgId, actorUserId }, client, tx)
    })
    return this.get(orgId)
  }

  // What a booking needs to offer online payment, or null while it is off.
  async offer(orgId: string): Promise<{ live: boolean } | null> {
    const row = await this.prisma.paymentGateway.findUnique({ where: { orgId }, select: { enabled: true, status: true, keyId: true } })
    if (!row?.enabled || row.status !== 'connected' || !row.keyId || !this.key) return null
    const live = isLiveKey(row.keyId)
    return live && !this.env.RAZORPAY_LIVE_MODE ? null : { live }
  }

  async mode(orgId: string): Promise<boolean> {
    const row = await this.prisma.paymentGateway.findUnique({ where: { orgId }, select: { keyId: true } })
    return row?.keyId ? isLiveKey(row.keyId) : this.env.RAZORPAY_LIVE_MODE
  }

  // Keys for a payment made in this mode; null once the clinic has disconnected or moved to the other mode.
  async credentials(orgId: string, live: boolean): Promise<GatewayCredentials | null> {
    const row = await this.prisma.paymentGateway.findUnique({ where: { orgId } })
    const { keySecret } = this.open(row)
    if (!row?.keyId || !keySecret || isLiveKey(row.keyId) !== live) return null
    return { keyId: row.keyId, keySecret, live }
  }

  async byWebhookToken(token: string) {
    const row = await this.prisma.paymentGateway.findUnique({ where: { webhookToken: token } })
    const { webhookSecret } = this.open(row)
    return row && webhookSecret ? { orgId: row.orgId, webhookSecret } : null
  }

  async webhookSeen(orgId: string) {
    await this.prisma.paymentGateway.updateMany({ where: { orgId }, data: { webhookSeenAt: new Date() } })
  }

  private open(row: PaymentGateway | null): { keySecret?: string; webhookSecret?: string } {
    if (!row?.secret || !this.key) return {}
    try {
      return openSecret(this.key, row.secret)
    } catch {
      // Sealed with another MESSAGING_SECRET_KEY: the secrets must be entered again.
      return {}
    }
  }

  // Changing accounts mid-payment would leave money nobody here can look up.
  private async assertIdle(orgId: string) {
    const [payments, refunds] = await Promise.all([
      this.prisma.onlinePayment.count({ where: { orgId, OR: [{ status: 'pending' }, { status: 'failed', expiresAt: { gt: new Date() } }] } }),
      this.prisma.onlineRefund.count({ where: { orgId, status: { in: ['requested', 'pending'] } } }),
    ])
    if (payments || refunds) throw conflict('PAYMENTS_PENDING', 'Payments or refunds are still in progress on this Razorpay account. Turn online payment off and try again when they have finished.')
  }
}

const changed = () => conflict('GATEWAY_CHANGED', 'These settings were changed by someone else. Reload and try again.')
