import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, Res, VERSION_NEUTRAL } from '@nestjs/common'
import type { Response } from 'express'
import { z } from 'zod'
import { AuditService } from '../../common/audit/audit.service'
import { Client } from '../../common/decorators/client.decorator'
import { notFound } from '../../common/errors/app-error'
import type { AccessContext, AppRequest, AuthContext, ClientInfo } from '../../common/utils/request'
import { parse } from '../../common/validation/validation'
import { CurrentAuth, Public } from '../auth/auth.decorators'
import { CurrentAccess, RequireAnyPermission, RequirePermissions } from '../permissions/access.decorators'
import { BRIDGE_PREFIX } from './abdm.config'
import { acknowledgement, isFacilityId } from './abdm.logic'
import { AbdmCallbacksService } from './callbacks.service'
import { AbdmFacilitiesService } from './facilities.service'
import { AbdmHipLinkingService } from './hip-linking.service'
import { AbdmHipTransferService } from './hip-transfer.service'
import { HI_TYPES, MAX_KEEP_DAYS } from './hiu.logic'
import { AbdmHiuService, DATA_PUSH_ROUTE } from './hiu.service'
import { AbdmTransactionsService } from './transactions.service'

const facilityInput = z.object({
  facilityId: z
    .string({ error: 'Enter the HFR facility ID.' })
    .trim()
    .refine(isFacilityId, 'Enter the HFR facility ID exactly as ABDM shows it (letters, digits, dots, hyphens or underscores).'),
  hipEnabled: z.boolean(),
  hiuEnabled: z.boolean(),
  // The MSG91 flow id of a DLT-approved template whose first variable is the code and second the branch name.
  linkOtpTemplateRef: z.string().trim().max(120).nullish().transform((value) => (value === undefined ? undefined : value || null)),
})

const day = (label: string) => z.iso.date({ error: `Enter the ${label} as a date.` }).transform((value) => new Date(`${value}T00:00:00.000+05:30`))
const recordRequestInput = z
  .object({
    branchId: z.uuid({ error: 'Choose the branch making the request.' }),
    hiTypes: z.array(z.enum(HI_TYPES, { error: 'Choose a record type from the list.' })).min(1, 'Choose at least one record type.').max(HI_TYPES.length),
    dateFrom: day('start date'),
    // The whole end day is included.
    dateTo: day('end date').transform((value) => new Date(value.getTime() + 24 * 60 * 60_000 - 1)),
    keepDays: z.number({ error: 'Choose how long to keep the records.' }).int().min(1).max(MAX_KEEP_DAYS),
  })
  .transform((value) => ({ ...value, hiTypes: [...new Set(value.hiTypes)] }))

const page = {
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}
const transactionQuery = z.object({ status: z.enum(['queued', 'sending', 'accepted', 'completed', 'failed', 'unknown', 'timed_out']).optional(), ...page })
const callbackQuery = z.object({ status: z.enum(['received', 'processing', 'processed', 'unhandled', 'failed']).optional(), ...page })

// ABDM settings for the clinic: which branches are HFR facilities, the live connection check, and the exchange log.
// Facility settings are an organisation setting; the exchange log and retries need abdm.manage.
@Controller({ path: 'abdm', version: '1' })
export class AbdmController {
  constructor(
    private readonly facilities: AbdmFacilitiesService,
    private readonly transactions: AbdmTransactionsService,
    private readonly linking: AbdmHipLinkingService,
    private readonly sharing: AbdmHipTransferService,
    private readonly hiu: AbdmHiuService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @RequireAnyPermission('settings.organisation', 'abdm.manage')
  async status(@CurrentAccess() access: AccessContext) {
    return { data: await this.facilities.status(access) }
  }

  @Post('check')
  @HttpCode(200)
  @RequireAnyPermission('settings.organisation', 'abdm.manage')
  async check(@CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.facilities.check(access, auth.userId, client) }
  }

  @Put('facilities/:branchId')
  @RequirePermissions('settings.organisation')
  async saveFacility(@Param('branchId', ParseUUIDPipe) branchId: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.facilities.save(access, branchId, parse(facilityInput, body), auth.userId, client) }
  }

  @Delete('facilities/:branchId')
  @RequirePermissions('settings.organisation')
  async removeFacility(@Param('branchId', ParseUUIDPipe) branchId: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.facilities.remove(access, branchId, auth.userId, client) }
  }

  @Get('transactions')
  @RequirePermissions('abdm.manage')
  async transactionList(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.transactions.list(access.orgId, parse(transactionQuery, query)) }
  }

  @Post('transactions/:id/retry')
  @HttpCode(200)
  @RequirePermissions('abdm.manage')
  async retry(@Param('id', ParseUUIDPipe) id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.transactions.retry(access, id, auth.userId, client) }
  }

  // Where linking stands for one patient: link tokens (never their values) and each visit's link.
  @Get('patients/:patientId/links')
  @RequirePermissions('abdm.manage')
  async patientLinks(@Param('patientId', ParseUUIDPipe) patientId: string, @CurrentAccess() access: AccessContext) {
    const status = await this.linking.patientStatus(access.orgId, patientId)
    if (!status) throw notFound('Patient not found.')
    return { data: status }
  }

  // The consents ABDM sent for one patient, and every record type disclosed under them.
  @Get('patients/:patientId/sharing')
  @RequirePermissions('abdm.manage')
  async patientSharing(@Param('patientId', ParseUUIDPipe) patientId: string, @CurrentAccess() access: AccessContext) {
    if (!(await this.linking.patientStatus(access.orgId, patientId))) throw notFound('Patient not found.')
    return { data: await this.sharing.patientSharing(access.orgId, patientId) }
  }

  @Post('patients/:patientId/links/retry')
  @HttpCode(200)
  @RequirePermissions('abdm.manage')
  async retryLinks(@Param('patientId', ParseUUIDPipe) patientId: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    if (!(await this.linking.patientStatus(access.orgId, patientId))) throw notFound('Patient not found.')
    const result = await this.linking.retry(access.orgId, patientId)
    if (result.retried) await this.audit.record({ action: 'abdm.links.retried', entityType: 'patient', entityId: patientId, orgId: access.orgId, actorUserId: auth.userId }, client)
    return { data: result }
  }

  // Records requested from other facilities for one patient (M3): the requests, what each facility granted, and the
  // records held, without their contents.
  @Get('patients/:patientId/records')
  @RequirePermissions('clinical.abdm_records')
  async patientRecords(@Param('patientId', ParseUUIDPipe) patientId: string, @CurrentAccess() access: AccessContext) {
    return { data: await this.hiu.forPatient(access, patientId) }
  }

  @Post('patients/:patientId/record-requests')
  @RequirePermissions('clinical.abdm_records')
  async requestRecords(@Param('patientId', ParseUUIDPipe) patientId: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.hiu.request(access, auth.userId, patientId, parse(recordRequestInput, body), client) }
  }

  @Post('record-requests/:id/status-check')
  @HttpCode(200)
  @RequirePermissions('clinical.abdm_records')
  async checkRecordRequest(@Param('id', ParseUUIDPipe) id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext) {
    return { data: await this.hiu.checkStatus(access, auth.userId, id) }
  }

  @Post('consent-artefacts/:id/refetch')
  @HttpCode(200)
  @RequirePermissions('clinical.abdm_records')
  async refetchRecords(@Param('id', ParseUUIDPipe) id: string, @CurrentAccess() access: AccessContext) {
    return { data: await this.hiu.refetch(access, id) }
  }

  @Get('received-records/:id')
  @RequirePermissions('clinical.abdm_records')
  async receivedRecord(@Param('id', ParseUUIDPipe) id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.hiu.readRecord(access, auth.userId, id, client) }
  }

  @Get('callbacks')
  @RequirePermissions('abdm.manage')
  async callbackList(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.transactions.callbacks(access.orgId, parse(callbackQuery, query)) }
  }

  @Get('callbacks/:id/body')
  @RequirePermissions('abdm.manage')
  async callbackBody(@Param('id', ParseUUIDPipe) id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.transactions.callbackBody(access, id, auth.userId, client) }
  }
}

// The bridge: the public address ABDM calls back on (<PUBLIC_API_URL>/abdm/api/v3/...). No session applies; every
// delivery goes through the checks in AbdmCallbacksService before anything is stored, and is answered 202 at once.
@Public()
@Controller({ path: BRIDGE_PREFIX, version: VERSION_NEUTRAL })
export class AbdmBridgeController {
  constructor(
    private readonly callbacks: AbdmCallbacksService,
    private readonly hiu: AbdmHiuService,
  ) {}

  // Records pushed by another facility for a data request of ours (M3). The address is ours to choose and carries a
  // one-off secret; the facility sends no ABDM credentials. Its body limit is raised in app.factory.ts.
  @Post(`${DATA_PUSH_ROUTE}/:token`)
  async dataPush(@Param('token') token: string, @Req() req: AppRequest, @Res() res: Response) {
    const outcome = await this.hiu.receivePush(token, req.body)
    if (outcome.status === 202) {
      res.status(202).end()
      return
    }
    res.status(outcome.status).json({ error: { code: outcome.status === 404 ? 'NOT_FOUND' : 'INVALID_PUSH', message: outcome.message ?? 'Not found.', details: [], traceId: req.traceId } })
  }

  @Post('api/v3/*rest')
  async receive(@Req() req: AppRequest, @Res() res: Response) {
    const path = req.path.slice(BRIDGE_PREFIX.length + 1)
    const outcome = await this.callbacks.receive(
      path,
      {
        authorization: req.get('authorization'),
        requestId: req.get('request-id'),
        hipId: req.get('x-hip-id'),
        hiuId: req.get('x-hiu-id'),
        names: Object.keys(req.headers).sort(),
      },
      req.body,
    )
    if (outcome.status === 202) {
      res.status(acknowledgement(path)).end()
      return
    }
    res.status(outcome.status).json({ error: { code: outcome.code, message: 'Refused.', details: [], traceId: req.traceId } })
  }
}
