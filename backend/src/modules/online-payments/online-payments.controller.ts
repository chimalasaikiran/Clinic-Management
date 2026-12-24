import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Put, Query, Req } from '@nestjs/common'
import type { RawBodyRequest } from '@nestjs/common'
import type { Request } from 'express'
import { Client } from '../../common/decorators/client.decorator'
import { RateLimitService } from '../../common/security/rate-limit.service'
import type { AccessContext, AuthContext, ClientInfo, PatientContext } from '../../common/utils/request'
import { parse, uuid } from '../../common/validation/validation'
import { CurrentAuth, Public } from '../auth/auth.decorators'
import { PATIENT_LIMITS } from '../patient-auth/patient.limits'
import { CurrentPatient, PatientRealm } from '../patient-auth/patient.decorators'
import { CurrentAccess, RequirePermissions } from '../permissions/access.decorators'
import { CheckoutService } from './checkout.service'
import { GatewayService } from './gateway.service'
import { exportSchema, gatewaySchema, listSchema, patientPaymentsSchema, refundSchema, summarySchema, verifySchema, versionSchema } from './online-payments.schemas'
import { OnlinePaymentsService } from './online-payments.service'
import { OnlineRefundsService } from './online-refunds.service'
import { RazorpayWebhooksService } from './razorpay-webhooks.service'

// The clinic's Razorpay account.
@Controller({ path: 'payment-gateway', version: '1' })
@RequirePermissions('settings.organisation')
export class PaymentGatewayController {
  constructor(private readonly gateway: GatewayService) {}

  @Get()
  async get(@CurrentAccess() access: AccessContext) {
    return { data: await this.gateway.get(access.orgId) }
  }

  @Put()
  async save(@Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.gateway.save(access, parse(gatewaySchema, body), auth.userId, client) }
  }

  @Delete()
  async disconnect(@Query() query: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.gateway.disconnect(access, parse(versionSchema, query).version, auth.userId, client) }
  }
}

// Online Transactions in the admin panel. Reading needs accounting.payments; returning money accounting.settlements too.
@Controller({ path: 'online-payments', version: '1' })
export class OnlinePaymentsController {
  constructor(
    private readonly payments: OnlinePaymentsService,
    private readonly refunds: OnlineRefundsService,
  ) {}

  @Get()
  @RequirePermissions('accounting.payments')
  async list(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    const { items, ...meta } = await this.payments.list(access, parse(listSchema, query))
    return { data: items, meta }
  }

  @Get('summary')
  @RequirePermissions('accounting.payments')
  async summary(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.payments.summary(access, parse(summarySchema, query)) }
  }

  @Get('export')
  @RequirePermissions('accounting.payments')
  async export(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.payments.export(access, parse(exportSchema, query)) }
  }

  @Get(':id')
  @RequirePermissions('accounting.payments')
  async get(@Param('id') id: string, @CurrentAccess() access: AccessContext) {
    return { data: await this.payments.get(access, parse(uuid, id)) }
  }

  @Post(':id/sync')
  @HttpCode(200)
  @RequirePermissions('accounting.payments')
  async sync(@Param('id') id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext) {
    return { data: await this.payments.sync(access, parse(uuid, id), auth.userId) }
  }

  @Post(':id/refunds')
  @HttpCode(201)
  @RequirePermissions('accounting.payments', 'accounting.settlements')
  async refund(@Param('id') id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    const paymentId = parse(uuid, id)
    const input = parse(refundSchema, body)
    await this.payments.assertInScope(access, paymentId)
    await this.refunds.request(access.orgId, paymentId, input, auth.userId, client)
    return { data: await this.payments.get(access, paymentId) }
  }
}

// The patient app's own payments.
@Controller({ path: 'patient/payments', version: '1' })
@PatientRealm()
export class PatientPaymentsController {
  constructor(
    private readonly checkout: CheckoutService,
    private readonly rateLimit: RateLimitService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Query() query: unknown, @CurrentPatient() patient: PatientContext) {
    const { items, ...meta } = await this.checkout.list(patient.accountId, parse(patientPaymentsSchema, query))
    return { data: items, meta }
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  async get(@Param('id') id: string, @CurrentPatient() patient: PatientContext) {
    return { data: await this.checkout.get(patient.accountId, parse(uuid, id)) }
  }

  @Post(':id/verify')
  @HttpCode(200)
  async verify(@Param('id') id: string, @Body() body: unknown, @CurrentPatient() patient: PatientContext) {
    const input = parse(verifySchema, body)
    await this.rateLimit.consume(PATIENT_LIMITS.paymentAccount, patient.accountId)
    return { data: await this.checkout.verify(patient.accountId, parse(uuid, id), input) }
  }

  @Post(':id/sync')
  @HttpCode(200)
  async sync(@Param('id') id: string, @CurrentPatient() patient: PatientContext) {
    await this.rateLimit.consume(PATIENT_LIMITS.paymentAccount, patient.accountId)
    return { data: await this.checkout.sync(patient.accountId, parse(uuid, id)) }
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(@Param('id') id: string, @CurrentPatient() patient: PatientContext) {
    await this.rateLimit.consume(PATIENT_LIMITS.paymentAccount, patient.accountId)
    return { data: await this.checkout.cancel(patient.accountId, parse(uuid, id)) }
  }
}

// Called by Razorpay: no session. The token names the clinic and the signature proves the caller.
@Controller({ path: 'webhooks/razorpay', version: '1' })
@Public()
export class RazorpayWebhookController {
  constructor(private readonly webhooks: RazorpayWebhooksService) {}

  @Post(':token')
  @HttpCode(200)
  async receive(@Param('token') token: string, @Req() req: RawBodyRequest<Request>, @Body() body: unknown) {
    return { data: await this.webhooks.receive(token, req.rawBody, { signature: req.get('x-razorpay-signature'), eventId: req.get('x-razorpay-event-id') }, body) }
  }
}
