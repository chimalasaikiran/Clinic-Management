import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, Res, VERSION_NEUTRAL } from '@nestjs/common'
import type { Response } from 'express'
import { z } from 'zod'
import { Client } from '../../common/decorators/client.decorator'
import type { AccessContext, AppRequest, AuthContext, ClientInfo } from '../../common/utils/request'
import { parse } from '../../common/validation/validation'
import { CurrentAuth, Public } from '../auth/auth.decorators'
import { CurrentAccess, RequireAnyPermission, RequirePermissions } from '../permissions/access.decorators'
import { NhcxClaimsService } from './claims-exchange.service'
import { NhcxMessagesService } from './messages.service'
import { NHCX_PREFIX } from './nhcx.logic'
import { NhcxParticipantsService } from './participants.service'
import { NhcxQueriesService } from './queries.service'

const codeInput = z.object({ code: z.string().trim().max(80).nullable().transform((value) => value || null) })
const keyInput = z.object({ replace: z.boolean().default(false) })
const replyInput = z.object({
  reply: z.string({ error: 'Write the answer to the insurer.' }).trim().min(1, 'Write the answer to the insurer.').max(2000),
  documentIds: z.array(z.uuid()).max(20).default([]),
})
const communicationQuery = z.object({ claimId: z.uuid().optional(), status: z.enum(['open', 'sent', 'failed']).optional() })
const noticeQuery = z.object({ claimId: z.uuid().optional(), outcome: z.enum(['settled', 'recorded', 'unmatched', 'not_settled']).optional() })
const eligibilityInput = z.object({ branchId: z.uuid().nullish().transform((value) => value ?? null) })
const messageQuery = z.object({
  claimId: z.uuid().optional(),
  direction: z.enum(['outgoing', 'incoming']).optional(),
  status: z.enum(['queued', 'sending', 'accepted', 'failed', 'unknown', 'received', 'processed', 'unhandled']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.iso.datetime().transform((value) => new Date(value)).optional(),
})

// NHCX set-up: each branch's key, certificate and participant code, insurers' participant codes, and the message
// log. Keys and codes are organisation settings; the registry check and the log need abdm.manage.
@Controller({ path: 'nhcx', version: '1' })
export class NhcxController {
  constructor(
    private readonly participants: NhcxParticipantsService,
    private readonly messages: NhcxMessagesService,
    private readonly claims: NhcxClaimsService,
    private readonly queries: NhcxQueriesService,
  ) {}

  @Get()
  @RequireAnyPermission('settings.organisation', 'abdm.manage')
  async status(@CurrentAccess() access: AccessContext) {
    return { data: await this.participants.status(access) }
  }

  @Post('branches/:branchId/key')
  @HttpCode(201)
  @RequirePermissions('settings.organisation')
  async createKey(@Param('branchId', ParseUUIDPipe) branchId: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.participants.createKeys(access, branchId, parse(keyInput, body ?? {}).replace, auth.userId, client) }
  }

  @Put('branches/:branchId/code')
  @RequirePermissions('settings.organisation')
  async setCode(@Param('branchId', ParseUUIDPipe) branchId: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.participants.setCode(access, branchId, parse(codeInput, body).code, auth.userId, client) }
  }

  @Post('branches/:branchId/check')
  @HttpCode(200)
  @RequireAnyPermission('settings.organisation', 'abdm.manage')
  async check(@Param('branchId', ParseUUIDPipe) branchId: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.participants.check(access, branchId, auth.userId, client) }
  }

  // The certificate file, for registering with NHCX by hand. It holds only the public key.
  @Get('branches/:branchId/certificate')
  @RequireAnyPermission('settings.organisation', 'abdm.manage')
  async certificate(@Param('branchId', ParseUUIDPipe) branchId: string, @CurrentAccess() access: AccessContext, @Res() res: Response) {
    const { fileName, pem } = await this.participants.certificate(access, branchId)
    res.setHeader('Content-Type', 'application/x-pem-file')
    res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/[^A-Za-z0-9._-]/g, '_')}"`)
    res.send(pem)
  }

  @Put('partners/:partnerId/code')
  @RequirePermissions('settings.organisation')
  async setPartnerCode(@Param('partnerId', ParseUUIDPipe) partnerId: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.participants.setPartnerCode(access, partnerId, parse(codeInput, body).code, auth.userId, client) }
  }

  // ─── Policies and claims ────────────────────────────────────────────────────

  @Get('policies/:policyId')
  @RequirePermissions('insurance.view')
  async policy(@Param('policyId', ParseUUIDPipe) policyId: string, @CurrentAccess() access: AccessContext) {
    return { data: await this.claims.policyView(access, policyId) }
  }

  @Post('policies/:policyId/eligibility')
  @HttpCode(201)
  @RequirePermissions('insurance.view', 'insurance.policies')
  async eligibility(@Param('policyId', ParseUUIDPipe) policyId: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.claims.checkEligibility(access, policyId, parse(eligibilityInput, body ?? {}).branchId, auth.userId, client) }
  }

  @Get('claims/:claimId')
  @RequirePermissions('insurance.view')
  async claim(@Param('claimId', ParseUUIDPipe) claimId: string, @CurrentAccess() access: AccessContext) {
    const view = await this.claims.claimView(access, claimId)
    const [questions, paymentNotices] = await Promise.all([this.queries.communications(access, { claimId }), this.queries.paymentNotices(access, { claimId })])
    return { data: { ...view, questions, paymentNotices } }
  }

  // Insurers' questions, newest first; open ones are waiting for the clinic.
  @Get('questions')
  @RequirePermissions('insurance.view')
  async questions(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.queries.communications(access, parse(communicationQuery, query)) }
  }

  @Post('questions/:id/reply')
  @HttpCode(201)
  @RequirePermissions('insurance.view', 'insurance.process')
  async reply(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.queries.reply(access, id, parse(replyInput, body), auth.userId, client) }
  }

  @Get('payment-notices')
  @RequirePermissions('insurance.view')
  async paymentNotices(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.queries.paymentNotices(access, parse(noticeQuery, query)) }
  }

  @Post('claims/:claimId/preauth')
  @HttpCode(201)
  @RequirePermissions('insurance.view', 'insurance.process')
  async preauth(@Param('claimId', ParseUUIDPipe) claimId: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.claims.preauth(access, claimId, auth.userId, client) }
  }

  @Post('claims/:claimId/submit')
  @HttpCode(201)
  @RequirePermissions('insurance.view', 'insurance.process')
  async submit(@Param('claimId', ParseUUIDPipe) claimId: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.claims.submit(access, claimId, auth.userId, client) }
  }

  @Get('messages')
  @RequirePermissions('abdm.manage')
  async list(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.messages.list(access, parse(messageQuery, query)) }
  }

  @Post('messages/:id/retry')
  @HttpCode(200)
  @RequirePermissions('abdm.manage')
  async retry(@Param('id', ParseUUIDPipe) id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.messages.retry(access, id, auth.userId, client) }
  }

  @Post('messages/:id/status-check')
  @HttpCode(201)
  @RequirePermissions('abdm.manage')
  async statusCheck(@Param('id', ParseUUIDPipe) id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.messages.statusCheck(access, id, auth.userId, client) }
  }
}

// Where NHCX delivers messages: the endpoint_url each branch registers is <PUBLIC_API_URL>/nhcx, and NHCX appends
// /v1/<action>. Messages are encrypted for the addressed participant's key; the answer is the receipt NHCX expects.
@Public()
@Controller({ path: NHCX_PREFIX, version: VERSION_NEUTRAL })
export class NhcxEndpointController {
  constructor(private readonly messages: NhcxMessagesService) {}

  @Post('v1/*rest')
  async receive(@Req() req: AppRequest, @Res() res: Response) {
    const action = req.path.slice(`/${NHCX_PREFIX}/v1/`.length).replace(/\/+$/, '')
    const outcome = await this.messages.receive(action, req.body)
    res.status(outcome.status).json(outcome.body)
  }
}
