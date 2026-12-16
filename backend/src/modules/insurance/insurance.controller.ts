import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Query, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import { Client } from '../../common/decorators/client.decorator'
import { forbidden } from '../../common/errors/app-error'
import type { AccessContext, AuthContext, ClientInfo } from '../../common/utils/request'
import { parse, uuid } from '../../common/validation/validation'
import { CurrentAuth } from '../auth/auth.decorators'
import { CurrentAccess, OrgFromQuery, RequireAnyPermission, RequirePermissions } from '../permissions/access.decorators'
import { ClaimsService } from './claims.service'
import { sendDocument } from './documents'
import {
  archivePolicySchema, claimDocumentQuery, claimFilterSchema, claimListSchema, claimReferencesSchema, claimSearchSchema, claimStatusSchema, createClaimSchema, createPolicySchema, downloadQuery,
  invoiceSearchSchema, optionsQuerySchema, policyDocumentQuery, policyQuerySchema, policyRegisterSchema, updateClaimSchema, updatePolicySchema, verifyPolicySchema,
} from './insurance.schemas'
import { PoliciesService } from './policies.service'

// Patients' insurance policies. Seeing them needs insurance.view, changing them insurance.policies.
@Controller({ path: 'insurance/policies', version: '1' })
export class PoliciesController {
  constructor(private readonly policies: PoliciesService) {}

  @Get()
  @RequirePermissions('insurance.view')
  async list(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.policies.list(access, parse(policyQuerySchema, query).patientId) }
  }

  @Get('register')
  @RequirePermissions('insurance.view')
  async register(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    const { items, ...meta } = await this.policies.register(access, parse(policyRegisterSchema, query))
    return { data: items, meta }
  }

  @Post()
  @HttpCode(201)
  @RequirePermissions('insurance.view', 'insurance.policies')
  async create(@Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.policies.create(access, auth.userId, parse(createPolicySchema, body), client) }
  }

  // Links and image previews cannot send the organisation header: it comes as ?orgId=.
  @Get('documents/:documentId')
  @OrgFromQuery()
  @RequirePermissions('insurance.view')
  async document(@Param('documentId') documentId: string, @Query() query: unknown, @CurrentAccess() access: AccessContext, @Res() res: Response) {
    sendDocument(res, await this.policies.document(access, parse(uuid, documentId)), parse(downloadQuery, query).download === '1')
  }

  @Patch(':id')
  @RequirePermissions('insurance.view', 'insurance.policies')
  async update(@Param('id') id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.policies.update(access, parse(uuid, id), auth.userId, parse(updatePolicySchema, body), client) }
  }

  @Post(':id/verification')
  @HttpCode(200)
  @RequirePermissions('insurance.view', 'insurance.policies')
  async verify(@Param('id') id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    const { verified, version } = parse(verifyPolicySchema, body)
    return { data: await this.policies.verify(access, parse(uuid, id), auth.userId, verified, version, client) }
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermissions('insurance.view', 'insurance.policies')
  async archive(@Param('id') id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    const { archived, version } = parse(archivePolicySchema, body)
    return { data: await this.policies.archive(access, parse(uuid, id), auth.userId, archived, version, client) }
  }

  @Get(':id/history')
  @RequirePermissions('insurance.view')
  async history(@Param('id') id: string, @CurrentAccess() access: AccessContext) {
    return { data: await this.policies.history(access, parse(uuid, id)) }
  }

  // The file is the raw request body; its name travels in X-File-Name, URI-encoded.
  @Post(':id/documents')
  @HttpCode(201)
  @RequirePermissions('insurance.view', 'insurance.policies')
  async upload(@Param('id') id: string, @Query() query: unknown, @Req() req: Request, @Headers('x-file-name') name: string | undefined, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.policies.addDocument(access, parse(uuid, id), auth.userId, parse(policyDocumentQuery, query).kind, req.body, name, client) }
  }

  @Delete(':id/documents/:documentId')
  @RequirePermissions('insurance.view', 'insurance.policies')
  async removeDocument(@Param('id') id: string, @Param('documentId') documentId: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.policies.removeDocument(access, parse(uuid, id), parse(uuid, documentId), auth.userId, client) }
  }
}

// Claims. insurance.claims prepares drafts; insurance.process submits them and records what the insurer decided and paid.
@Controller({ path: 'insurance/claims', version: '1' })
export class ClaimsController {
  constructor(private readonly claims: ClaimsService) {}

  @Get()
  @RequirePermissions('insurance.view')
  async list(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    const { items, ...meta } = await this.claims.list(access, parse(claimListSchema, query))
    return { data: items, meta }
  }

  @Get('summary')
  @RequirePermissions('insurance.view')
  async summary(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.claims.summary(access, parse(claimFilterSchema, query)) }
  }

  @Get('report')
  @RequirePermissions('insurance.view', 'reports.view')
  async report(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.claims.report(access, parse(claimFilterSchema, query)) }
  }

  @Get('export')
  @RequirePermissions('insurance.view', 'reports.export')
  async export(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.claims.export(access, parse(claimSearchSchema, query)) }
  }

  @Get('invoices')
  @RequirePermissions('insurance.view', 'insurance.claims')
  async invoices(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.claims.invoices(access, parse(invoiceSearchSchema, query)) }
  }

  @Get('options')
  @RequirePermissions('insurance.view', 'insurance.claims')
  async options(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.claims.options(access, parse(optionsQuerySchema, query).invoiceId) }
  }

  @Get('documents/:documentId')
  @OrgFromQuery()
  @RequirePermissions('insurance.view')
  async document(@Param('documentId') documentId: string, @Query() query: unknown, @CurrentAccess() access: AccessContext, @Res() res: Response) {
    sendDocument(res, await this.claims.document(access, parse(uuid, documentId)), parse(downloadQuery, query).download === '1')
  }

  @Post()
  @HttpCode(201)
  @RequirePermissions('insurance.view', 'insurance.claims')
  async create(@Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.claims.create(access, auth.userId, parse(createClaimSchema, body), client) }
  }

  @Get(':id')
  @RequirePermissions('insurance.view')
  async get(@Param('id') id: string, @CurrentAccess() access: AccessContext) {
    return { data: await this.claims.get(access, parse(uuid, id)) }
  }

  @Patch(':id')
  @RequirePermissions('insurance.view', 'insurance.claims')
  async update(@Param('id') id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.claims.update(access, parse(uuid, id), auth.userId, parse(updateClaimSchema, body), client) }
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermissions('insurance.view', 'insurance.claims')
  async discard(@Param('id') id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    await this.claims.discard(access, parse(uuid, id), auth.userId, client)
  }

  @Patch(':id/references')
  @RequirePermissions('insurance.view', 'insurance.process')
  async references(@Param('id') id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.claims.references(access, parse(uuid, id), auth.userId, parse(claimReferencesSchema, body), client) }
  }

  @Post(':id/status')
  @HttpCode(200)
  @RequirePermissions('insurance.view', 'insurance.process')
  async move(@Param('id') id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.claims.move(access, parse(uuid, id), auth.userId, parse(claimStatusSchema, body), client) }
  }

  // Claim staff add any document; a clinician adds treatment documents for their own patients (checked in the service).
  @Post(':id/documents')
  @HttpCode(201)
  @RequireAnyPermission('insurance.claims', 'insurance.process', 'clinical.write')
  async upload(@Param('id') id: string, @Query() query: unknown, @Req() req: Request, @Headers('x-file-name') name: string | undefined, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    if (!access.permissions.has('insurance.view')) throw forbidden('PERMISSION_DENIED', 'Your role does not allow this action.')
    return { data: await this.claims.addDocument(access, parse(uuid, id), auth.userId, parse(claimDocumentQuery, query).kind, req.body, name, client) }
  }

  @Delete(':id/documents/:documentId')
  @RequirePermissions('insurance.view', 'insurance.claims')
  async removeDocument(@Param('id') id: string, @Param('documentId') documentId: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.claims.removeDocument(access, parse(uuid, id), parse(uuid, documentId), auth.userId, client) }
  }
}
