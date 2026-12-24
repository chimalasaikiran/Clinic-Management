import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common'
import { z } from 'zod'
import { Client } from '../../common/decorators/client.decorator'
import type { ClientInfo, PatientContext } from '../../common/utils/request'
import { parse, uuid } from '../../common/validation/validation'
import { CurrentPatient, PatientRealm } from '../patient-auth/patient.decorators'
import { PATIENT_ABHA_KINDS, PatientAbhaService } from './patient-abha.service'

const digits = z.string().trim().max(40)
const startInput = z.object({
  orgId: uuid,
  kind: z.enum(PATIENT_ABHA_KINDS),
  abhaNumber: digits.optional(),
  abhaAddress: z.string().trim().max(60).optional(),
  mobile: digits.optional(),
  otpSystem: z.enum(['aadhaar', 'abdm']).optional(),
})
const otpRequest = z.object({ otpSystem: z.enum(['aadhaar', 'abdm']).optional(), index: z.number().int().min(0).max(100).optional() })
const verifyInput = z.object({ otp: z.string().trim().max(10) })
const chooseInput = z.object({ abhaNumber: z.string().trim().min(1).max(20) })

// The patient app: a patient verifies the ABHA they already have and links it to their own record at a clinic.
@Controller({ path: 'patient/abha', version: '1' })
@PatientRealm()
export class PatientAbhaController {
  constructor(private readonly abha: PatientAbhaService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async records(@CurrentPatient() patient: PatientContext) {
    return { data: await this.abha.records(patient.accountId) }
  }

  @Post('flows')
  @HttpCode(201)
  async start(@Body() body: unknown, @CurrentPatient() patient: PatientContext, @Client() client: ClientInfo) {
    return { data: await this.abha.start(patient.accountId, parse(startInput, body), client) }
  }

  // Who was given the patient's records through ABDM, and what the clinic asked other facilities for.
  @Get('sharing')
  @Header('Cache-Control', 'no-store')
  async sharing(@CurrentPatient() patient: PatientContext) {
    return { data: await this.abha.sharing(patient.accountId) }
  }

  @Get('flows/:id')
  @Header('Cache-Control', 'no-store')
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentPatient() patient: PatientContext) {
    return { data: await this.abha.get(patient.accountId, id) }
  }

  @Post('flows/:id/otp')
  @HttpCode(200)
  async otp(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentPatient() patient: PatientContext) {
    return { data: await this.abha.requestOtp(patient.accountId, id, parse(otpRequest, body)) }
  }

  @Post('flows/:id/resend')
  @HttpCode(200)
  async resend(@Param('id', ParseUUIDPipe) id: string, @CurrentPatient() patient: PatientContext) {
    return { data: await this.abha.resend(patient.accountId, id) }
  }

  @Post('flows/:id/verify')
  @HttpCode(200)
  async verify(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentPatient() patient: PatientContext) {
    return { data: await this.abha.verify(patient.accountId, id, parse(verifyInput, body).otp) }
  }

  @Post('flows/:id/account')
  @HttpCode(200)
  async choose(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @CurrentPatient() patient: PatientContext) {
    return { data: await this.abha.choose(patient.accountId, id, parse(chooseInput, body).abhaNumber) }
  }

  @Post('flows/:id/link')
  @HttpCode(200)
  async link(@Param('id', ParseUUIDPipe) id: string, @CurrentPatient() patient: PatientContext, @Client() client: ClientInfo) {
    return { data: await this.abha.link(patient.accountId, id, client) }
  }
}
