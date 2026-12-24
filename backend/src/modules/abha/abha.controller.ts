import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common'
import type { Response } from 'express'
import { z } from 'zod'
import { Client } from '../../common/decorators/client.decorator'
import type { AccessContext, AuthContext, ClientInfo } from '../../common/utils/request'
import { pagination, parse, uuid } from '../../common/validation/validation'
import { CurrentAuth } from '../auth/auth.decorators'
import { createPatientSchema } from '../patients/patients.schemas'
import { CurrentAccess, OrgFromQuery, RequireAnyPermission, RequirePermissions } from '../permissions/access.decorators'
import { AbhaFlowsService, staffActor } from './abha-flows.service'
import { AbhaLinksService } from './abha-links.service'
import { beneficiaryConfirmation, ENROLMENT_CONSENT, ENROLMENT_DECLARATIONS, ENROLMENT_TERMS, RESEND_LIMIT_MESSAGE, RESEND_WAIT_SECONDS, MAX_RESENDS, workerConfirmation } from './abha.logic'
import { ScanShareService } from './scan-share.service'

const digits = z.string().trim().max(40)
const consent = z.object({
  agreedToTerms: z.boolean(),
  declarations: z.record(z.string(), z.boolean()),
  workerConfirmed: z.boolean(),
  beneficiaryConfirmed: z.boolean(),
  language: z.enum(['en']).default('en'),
  beneficiaryName: z.string().trim().max(120).nullish(),
})
const startInput = z.object({
  kind: z.enum(['create_aadhaar', 'login_aadhaar', 'login_abha_number', 'login_abha_address', 'find_mobile']),
  patientId: uuid.nullish().transform((value) => value ?? null),
  aadhaar: digits.optional(),
  abhaNumber: digits.optional(),
  abhaAddress: z.string().trim().max(60).optional(),
  mobile: digits.optional(),
  otpSystem: z.enum(['aadhaar', 'abdm']).optional(),
  consent: consent.optional(),
})
const otpRequest = z.object({ otpSystem: z.enum(['aadhaar', 'abdm']).optional(), index: z.number().int().min(0).max(100).optional() })
const verifyInput = z.object({ otp: z.string().trim().max(10), mobile: digits.optional() })
const chooseInput = z.object({ abhaNumber: z.string().trim().min(1).max(20) })
const addressInput = z.object({ abhaAddress: z.string().trim().max(40).nullable() })
const mobileInput = z.object({ mobile: digits })
const linkInput = z.object({ patientId: uuid })
const unlinkInput = z.object({ reason: z.string().trim().min(3, 'Say why the ABHA is being unlinked.').max(240) })
const counterInput = z.object({ branchId: uuid, counterId: z.string().trim().max(20), name: z.string().trim().min(1, 'Name the counter.').max(80) })
const counterUpdate = z.object({ name: z.string().trim().min(1, 'Name the counter.').max(80), active: z.boolean() })
const shareQuery = z.object({ branchId: uuid.optional(), status: z.enum(['waiting', 'held', 'closed']).optional(), ...pagination().shape })

// A card is served only as an image or a PDF, whatever ABDM labels it.
const cardType = (value: string) => (/^image\/(png|jpeg)$|^application\/pdf$/.test(value.split(';')[0]!.trim()) ? value.split(';')[0]!.trim() : 'application/octet-stream')

// ABHA at the desk: create an ABHA by Aadhaar OTP, or find and verify an existing one, then link it to a record or
// register a new record from it. Desk staff who register or edit patients use these routes.
@Controller({ path: 'abha', version: '1' })
export class AbhaController {
  constructor(
    private readonly flows: AbhaFlowsService,
    private readonly links: AbhaLinksService,
  ) {}

  // The consent text the screen shows word for word, and the OTP rules it enforces.
  @Get('consent')
  @RequireAnyPermission('patients.create', 'patients.edit')
  async consentText(@CurrentAuth() auth: AuthContext) {
    return {
      data: {
        ...ENROLMENT_CONSENT,
        terms: ENROLMENT_TERMS,
        declarations: ENROLMENT_DECLARATIONS,
        workerConfirmation: workerConfirmation('{worker}'),
        beneficiaryConfirmation: beneficiaryConfirmation('{beneficiary}'),
        // The healthcare worker's confirmation names the person signed in, filled from that login (CRT_ABHA_102).
        worker: await this.flows.workerName(auth.userId),
        otp: { resendWaitSeconds: RESEND_WAIT_SECONDS, maxResends: MAX_RESENDS, resendLimitMessage: RESEND_LIMIT_MESSAGE },
      },
    }
  }

  @Post('flows')
  @RequireAnyPermission('patients.create', 'patients.edit')
  async start(@Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.flows.start(access, staffActor(auth.userId), parse(startInput, body), client) }
  }

  @Get('flows/:id')
  @RequireAnyPermission('patients.create', 'patients.edit')
  async view(@Param('id', ParseUUIDPipe) id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext) {
    return { data: await this.flows.view(access, staffActor(auth.userId), id) }
  }

  @Post('flows/:id/otp')
  @HttpCode(200)
  @RequireAnyPermission('patients.create', 'patients.edit')
  async otp(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext) {
    return { data: await this.flows.requestOtp(access, staffActor(auth.userId), id, parse(otpRequest, body)) }
  }

  @Post('flows/:id/resend')
  @HttpCode(200)
  @RequireAnyPermission('patients.create', 'patients.edit')
  async resend(@Param('id', ParseUUIDPipe) id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext) {
    return { data: await this.flows.resend(access, staffActor(auth.userId), id) }
  }

  @Post('flows/:id/verify')
  @HttpCode(200)
  @RequireAnyPermission('patients.create', 'patients.edit')
  async verify(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext) {
    return { data: await this.flows.verify(access, staffActor(auth.userId), id, parse(verifyInput, body)) }
  }

  @Post('flows/:id/account')
  @HttpCode(200)
  @RequireAnyPermission('patients.create', 'patients.edit')
  async choose(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext) {
    return { data: await this.flows.choose(access, staffActor(auth.userId), id, parse(chooseInput, body).abhaNumber) }
  }

  @Get('flows/:id/address-suggestions')
  @RequireAnyPermission('patients.create', 'patients.edit')
  async suggestions(@Param('id', ParseUUIDPipe) id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext) {
    return { data: await this.flows.suggestions(access, staffActor(auth.userId), id) }
  }

  // abhaAddress null keeps the address the account already has.
  @Post('flows/:id/address')
  @HttpCode(200)
  @RequireAnyPermission('patients.create', 'patients.edit')
  async address(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext) {
    return { data: await this.flows.setAddress(access, staffActor(auth.userId), id, parse(addressInput, body).abhaAddress) }
  }

  @Post('flows/:id/create')
  @RequireAnyPermission('patients.create', 'patients.edit')
  async createFromLogin(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.flows.createFromLogin(access, staffActor(auth.userId), id, parse(consent, body), client) }
  }

  @Post('flows/:id/mobile-update/otp')
  @HttpCode(200)
  @RequireAnyPermission('patients.create', 'patients.edit')
  async mobileOtp(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext) {
    return { data: await this.flows.updateMobileOtp(access, staffActor(auth.userId), id, parse(mobileInput, body).mobile) }
  }

  @Get('flows/:id/card')
  @OrgFromQuery()
  @RequireAnyPermission('patients.create', 'patients.edit')
  async card(@Param('id', ParseUUIDPipe) id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Res() res: Response) {
    const card = await this.flows.card(access, staffActor(auth.userId), id)
    res.setHeader('Content-Type', cardType(card.contentType))
    res.setHeader('Content-Disposition', 'inline; filename="abha-card"')
    res.setHeader('Cache-Control', 'private, no-store')
    res.send(card.bytes)
  }

  @Post('flows/:id/link')
  @HttpCode(200)
  @RequirePermissions('patients.edit')
  async link(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.links.link(access, staffActor(auth.userId), id, parse(linkInput, body).patientId, client) }
  }

  @Post('flows/:id/register')
  @RequirePermissions('patients.create')
  async register(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.links.register(access, auth.userId, id, parse(createPatientSchema, body), client) }
  }

  @Get('patients/:patientId')
  @RequirePermissions('patients.view')
  async patient(@Param('patientId', ParseUUIDPipe) patientId: string, @CurrentAccess() access: AccessContext) {
    return { data: await this.links.forPatient(access, patientId) }
  }

  @Post('patients/:patientId/unlink')
  @HttpCode(200)
  @RequirePermissions('patients.edit')
  async unlink(@Param('patientId', ParseUUIDPipe) patientId: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.links.unlink(access, auth.userId, patientId, parse(unlinkInput, body).reason, client) }
  }
}

// Scan & Share: the registration counters (an organisation setting) and the tokens issued to shared profiles (the desk).
@Controller({ path: 'abdm', version: '1' })
export class ScanShareController {
  constructor(private readonly shares: ScanShareService) {}

  @Get('counters')
  @RequireAnyPermission('settings.organisation', 'abdm.manage')
  async counters(@CurrentAccess() access: AccessContext) {
    return { data: await this.shares.counterList(access) }
  }

  @Post('counters')
  @RequirePermissions('settings.organisation')
  async addCounter(@Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.shares.createCounter(access, auth.userId, parse(counterInput, body), client) }
  }

  @Patch('counters/:id')
  @RequirePermissions('settings.organisation')
  async updateCounter(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.shares.updateCounter(access, auth.userId, id, parse(counterUpdate, body), client) }
  }

  @Get('shares')
  @RequireAnyPermission('patients.create', 'bookings.create')
  async list(@Query() query: unknown, @CurrentAccess() access: AccessContext) {
    return { data: await this.shares.list(access, parse(shareQuery, query)) }
  }

  @Get('shares/:id')
  @RequireAnyPermission('patients.create', 'bookings.create')
  async detail(@Param('id', ParseUUIDPipe) id: string, @CurrentAccess() access: AccessContext) {
    return { data: await this.shares.detail(access, id) }
  }

  @Post('shares/:id/assign')
  @HttpCode(200)
  @RequirePermissions('patients.edit')
  async assign(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.shares.assign(access, auth.userId, id, parse(linkInput, body).patientId, client) }
  }

  @Post('shares/:id/register')
  @RequirePermissions('patients.create')
  async register(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.shares.register(access, auth.userId, id, parse(createPatientSchema, body), client) }
  }

  @Post('shares/:id/close')
  @HttpCode(200)
  @RequireAnyPermission('patients.create', 'bookings.create')
  async close(@Param('id', ParseUUIDPipe) id: string, @CurrentAuth() auth: AuthContext, @CurrentAccess() access: AccessContext, @Client() client: ClientInfo) {
    return { data: await this.shares.close(access, auth.userId, id, client) }
  }
}
