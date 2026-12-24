import { Injectable } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, unprocessable } from '../../common/errors/app-error'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { isUniqueViolation } from '../../database/prisma-errors'
import { PrismaService, Tx } from '../../database/prisma.service'
import { PatientsService } from '../patients/patients.service'
import type { CreatePatientInput } from '../patients/patients.schemas'
import { AbhaFlowsService, staffActor, type FlowActor } from './abha-flows.service'
import type { AbhaProfile } from './abha.logic'

export const ALREADY_LINKED = 'This ABHA profile is already linked to HMIS Beneficiary ID.'

const SOURCE: Record<string, string> = {
  create_aadhaar: 'created',
  login_aadhaar: 'aadhaar_otp',
  login_abha_number: 'abha_number',
  login_abha_address: 'abha_address',
  find_mobile: 'find_mobile',
}

export interface AttachInput {
  orgId: string
  patientId: string
  profile: AbhaProfile
  source: string
  flowId: string | null
  userId: string | null
}

// The one-ABHA-per-patient rule (TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER): before a record is created or linked, the
// ABHA number is looked up; one found elsewhere opens that record instead. The database enforces the same rule.
@Injectable()
export class AbhaLinksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly flows: AbhaFlowsService,
    private readonly patients: PatientsService,
    private readonly audit: AuditService,
  ) {}

  // Links a verified ABHA to an existing record. A patient links only to their own record; the caller checks that.
  async link(access: AccessContext, actor: FlowActor, flowId: string, patientId: string, client: ClientInfo) {
    const flow = await this.verifiedFlow(access, actor, flowId)
    await this.patients.get(access, patientId)
    const profile = flow.state.profile!
    const source = actor.accountId ? 'patient_app' : SOURCE[flow.kind]!
    await this.prisma.transaction(async (tx) => {
      await this.attach(tx, { orgId: access.orgId, patientId, profile, source, flowId, userId: actor.userId })
      await tx.abhaFlow.update({ where: { id: flowId }, data: { step: 'completed', completedAt: new Date(), patientId } })
      await tx.abhaEnrolmentConsent.updateMany({ where: { flowId, patientId: null }, data: { patientId } })
      await this.audit.record(
        {
          action: 'abha.linked', entityType: 'patient', entityId: patientId, orgId: access.orgId, actorUserId: actor.userId,
          details: { abhaNumber: profile.abhaNumber, source, kind: flow.kind, ...(actor.accountId ? { accountId: actor.accountId } : {}) },
        },
        client,
        tx,
      )
    })
    return this.forPatient(access, patientId)
  }

  // Registers a new patient from a verified ABHA. Name, date of birth and gender come from the ABHA and cannot be
  // changed on the form (VRFY_ABHA_101); address, mobile and the rest are the desk's to confirm or correct.
  async register(access: AccessContext, userId: string, flowId: string, input: CreatePatientInput, client: ClientInfo) {
    const flow = await this.verifiedFlow(access, staffActor(userId), flowId)
    const profile = flow.state.profile!
    if (!profile.name || !profile.gender) throw unprocessable('ABHA_PROFILE_INCOMPLETE', 'The ABHA profile has no name or gender, so a record cannot be filled from it.')
    let dateOfBirth = profile.dateOfBirth
    if (!dateOfBirth) {
      // ABDM gave only the year: the desk supplies the day and month, and the year must agree.
      if (!profile.yearOfBirth || !input.dateOfBirth.startsWith(`${profile.yearOfBirth}-`)) throw unprocessable('ABHA_DOB_MISMATCH', `The ABHA gives the year of birth as ${profile.yearOfBirth ?? 'unknown'}; the date of birth must fall in that year.`)
      dateOfBirth = input.dateOfBirth
    }
    if (profile.abhaNumber && (await this.holder(this.prisma, access.orgId, profile.abhaNumber))) throw conflict('ABHA_ALREADY_LINKED', ALREADY_LINKED)

    const fields = { ...input, fullName: profile.name, gender: profile.gender, dateOfBirth, abhaNumber: profile.abhaNumber }
    try {
      const patient = await this.patients.create(access, userId, fields, client, async (tx, created) => {
        await this.attach(tx, { orgId: access.orgId, patientId: created.id, profile, source: SOURCE[flow.kind]!, flowId, userId })
        await tx.abhaFlow.update({ where: { id: flowId }, data: { step: 'completed', completedAt: new Date(), patientId: created.id } })
        await tx.abhaEnrolmentConsent.updateMany({ where: { flowId, patientId: null }, data: { patientId: created.id } })
        await this.audit.record({ action: 'abha.linked', entityType: 'patient', entityId: created.id, orgId: access.orgId, actorUserId: userId, details: { abhaNumber: profile.abhaNumber, source: SOURCE[flow.kind]!, registered: true } }, client, tx)
      })
      return patient
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict('ABHA_ALREADY_LINKED', ALREADY_LINKED)
      throw error
    }
  }

  async unlink(access: AccessContext, userId: string, patientId: string, reason: string, client: ClientInfo) {
    await this.patients.get(access, patientId)
    await this.prisma.transaction(async (tx) => {
      const link = await tx.patientAbhaLink.findFirst({ where: { orgId: access.orgId, patientId, unlinkedAt: null } })
      if (!link) throw conflict('ABHA_NOT_LINKED', 'This patient has no verified ABHA linked.')
      await tx.patientAbhaLink.update({ where: { id: link.id }, data: { unlinkedAt: new Date(), unlinkedById: userId, unlinkReason: reason } })
      await tx.patient.updateMany({ where: { id: patientId, orgId: access.orgId, abhaNumber: link.abhaNumber }, data: { abhaNumber: null, version: { increment: 1 } } })
      await this.audit.record({ action: 'abha.unlinked', entityType: 'patient', entityId: patientId, orgId: access.orgId, actorUserId: userId, details: { abhaNumber: link.abhaNumber, reason } }, client, tx)
    })
    return this.forPatient(access, patientId)
  }

  // The patient's verified ABHA, its history and the enrolment consents recorded for them.
  async forPatient(access: AccessContext, patientId: string) {
    const patient = await this.patients.get(access, patientId)
    const [links, consents] = await Promise.all([
      this.prisma.patientAbhaLink.findMany({
        where: { orgId: access.orgId, patientId },
        orderBy: { linkedAt: 'desc' },
        select: {
          id: true, abhaNumber: true, abhaAddress: true, addresses: true, kycVerified: true, source: true, linkedAt: true, unlinkedAt: true, unlinkReason: true,
          linkedBy: { select: { fullName: true } }, unlinkedBy: { select: { fullName: true } },
        },
      }),
      this.prisma.abhaEnrolmentConsent.findMany({
        where: { orgId: access.orgId, patientId },
        orderBy: { agreedAt: 'desc' },
        select: { id: true, code: true, termsVersion: true, language: true, beneficiaryName: true, workerName: true, agreedAt: true },
      }),
    ])
    const current = links.find((link) => !link.unlinkedAt) ?? null
    return {
      patientId,
      current,
      // A number typed on the record without verification, shown as such.
      unverifiedNumber: !current && patient.abhaNumber ? patient.abhaNumber : null,
      history: links.filter((link) => link.unlinkedAt),
      consents,
    }
  }

  // Puts a verified ABHA on a record inside the caller's transaction. Linking the same ABHA again adds any new address;
  // a record already linked to a different ABHA, or an ABHA already on another record, is refused.
  async attach(tx: Tx, input: AttachInput) {
    const { profile } = input
    if (!profile.abhaNumber) throw unprocessable('ABHA_NUMBER_MISSING', 'This ABHA address has no ABHA number, so it cannot be linked to a record.')
    const holder = await this.holder(tx, input.orgId, profile.abhaNumber, input.patientId)
    if (holder) throw conflict('ABHA_ALREADY_LINKED', ALREADY_LINKED, [{ issue: `${holder.fullName} (${holder.mrn})` }])
    const current = await tx.patientAbhaLink.findFirst({ where: { orgId: input.orgId, patientId: input.patientId, unlinkedAt: null } })
    if (current && current.abhaNumber !== profile.abhaNumber) throw conflict('PATIENT_HAS_ABHA', 'This record is already linked to a different ABHA. Unlink it first if it was linked by mistake.')
    try {
      if (current) {
        const addresses = [...new Set([...(profile.abhaAddress ? [profile.abhaAddress] : []), ...current.addresses])]
        await tx.patientAbhaLink.update({ where: { id: current.id }, data: { abhaAddress: profile.abhaAddress ?? current.abhaAddress, addresses, kycVerified: profile.kycVerified ?? current.kycVerified } })
      } else {
        await tx.patientAbhaLink.create({
          data: {
            orgId: input.orgId, patientId: input.patientId, abhaNumber: profile.abhaNumber, abhaAddress: profile.abhaAddress, addresses: profile.addresses,
            kycVerified: profile.kycVerified, source: input.source, flowId: input.flowId, linkedById: input.userId,
          },
        })
      }
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict('ABHA_ALREADY_LINKED', ALREADY_LINKED)
      throw error
    }
    await tx.patient.updateMany({ where: { id: input.patientId, orgId: input.orgId, NOT: { abhaNumber: profile.abhaNumber } }, data: { abhaNumber: profile.abhaNumber, version: { increment: 1 } } })
    await tx.patient.updateMany({ where: { id: input.patientId, orgId: input.orgId, abhaNumber: null }, data: { abhaNumber: profile.abhaNumber, version: { increment: 1 } } })
  }

  // Another record that holds this ABHA number, verified or typed by hand.
  async holder(db: Tx | PrismaService, orgId: string, abhaNumber: string, exceptPatientId?: string) {
    const linked = await db.patientAbhaLink.findFirst({ where: { orgId, abhaNumber, unlinkedAt: null, ...(exceptPatientId ? { NOT: { patientId: exceptPatientId } } : {}) }, select: { patient: { select: { id: true, mrn: true, fullName: true } } } })
    if (linked) return linked.patient
    return db.patient.findFirst({ where: { orgId, abhaNumber, ...(exceptPatientId ? { NOT: { id: exceptPatientId } } : {}) }, select: { id: true, mrn: true, fullName: true } })
  }

  private async verifiedFlow(access: AccessContext, actor: FlowActor, flowId: string) {
    const flow = await this.flows.open(access, actor, flowId)
    if (flow.step !== 'verified' || !flow.state.profile) throw conflict('ABHA_STEP', 'Verify the ABHA before linking it to a record.')
    return flow
  }
}
