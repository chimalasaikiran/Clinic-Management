import { X509Certificate } from 'node:crypto'
import { Injectable } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, notFound, unprocessable } from '../../common/errors/app-error'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { PrismaService } from '../../database/prisma.service'
import { isUniqueViolation } from '../../database/prisma-errors'
import { AbdmGateway } from '../abdm/gateway.client'
import { openJson, sealJson } from '../abdm/sealed'
import { NhcxClient } from './nhcx.client'
import { clip, isParticipantCode, makeParticipantKeys, NhcxError, privateKeyFrom, readPublicKey, registrationCertificate, sameKey } from './nhcx.logic'

const PARTICIPANT_SELECT = {
  id: true, branchId: true, facilityId: true, participantCode: true, certificate: true, certificateExpiresAt: true,
  registryStatus: true, registryEndpoint: true, registryCertMatches: true, lastCheckedAt: true, lastError: true, createdAt: true, updatedAt: true,
} as const

// Each branch with an HFR ID can join NHCX as a provider. Clinic OS makes the key pair; the private key never leaves
// the server (kept encrypted), and the certificate is what the clinic registers with NHCX.
@Injectable()
export class NhcxParticipantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
    private readonly client: NhcxClient,
    private readonly audit: AuditService,
  ) {}

  async status(access: AccessContext) {
    const branchScope = access.branchScope === 'all' ? {} : { id: { in: [...access.branchScope] } }
    const [branches, partners] = await Promise.all([
      this.prisma.branch.findMany({
        where: { orgId: access.orgId, ...branchScope },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, code: true, abdmFacility: { select: { facilityId: true } } },
      }),
      this.prisma.insurancePartner.findMany({ where: { orgId: access.orgId }, orderBy: [{ type: 'asc' }, { name: 'asc' }], select: { id: true, name: true, type: true, active: true, nhcxCode: true } }),
    ])
    const participants = await this.prisma.nhcxParticipant.findMany({ where: { orgId: access.orgId, branchId: { in: branches.map((b) => b.id) } }, select: PARTICIPANT_SELECT })
    return {
      configured: this.client.configured,
      environment: this.gateway.settings.environment,
      endpointUrl: this.client.settings.endpointUrl,
      branches: branches.map((branch) => {
        const participant = participants.find((p) => p.branchId === branch.id)
        return {
          id: branch.id,
          name: branch.name,
          code: branch.code,
          facilityId: branch.abdmFacility?.facilityId ?? null,
          participant: participant ? this.view(participant) : null,
        }
      }),
      partners,
    }
  }

  private view(row: { [K in keyof typeof PARTICIPANT_SELECT]: unknown } & { certificate: string }) {
    const { certificate, ...rest } = row
    return { ...rest, encryptionCert: registrationCertificate(certificate) }
  }

  private async branchFacility(access: AccessContext, branchId: string) {
    if (access.branchScope !== 'all' && !access.branchScope.includes(branchId)) throw notFound('Branch not found.')
    const branch = await this.prisma.branch.findFirst({ where: { id: branchId, orgId: access.orgId }, select: { id: true, abdmFacility: { select: { facilityId: true } } } })
    if (!branch) throw notFound('Branch not found.')
    return branch.abdmFacility?.facilityId ?? null
  }

  private requireKey() {
    const key = this.gateway.settings.key
    if (!key) throw unprocessable('ABDM_NOT_CONFIGURED', 'ABDM_SECRET_KEY is not set on this server, so an NHCX key cannot be kept.')
    return key
  }

  // Makes the branch's key pair and certificate. Replacing an existing one ends messages encrypted for the old
  // certificate, so it needs `replace` and the new certificate must be registered with NHCX again.
  async createKeys(access: AccessContext, branchId: string, replace: boolean, actorUserId: string, client: ClientInfo) {
    const facilityId = await this.branchFacility(access, branchId)
    if (!facilityId) throw unprocessable('FACILITY_REQUIRED', 'Add this branch’s HFR ID under ABDM facilities first: NHCX identifies a provider by it.')
    const secret = this.requireKey()
    const existing = await this.prisma.nhcxParticipant.findUnique({ where: { branchId }, select: { id: true } })
    if (existing && !replace) throw conflict('NHCX_KEY_EXISTS', 'This branch already has an NHCX key. Replacing it means registering the new certificate with NHCX.')
    const keys = makeParticipantKeys(facilityId)
    const data = {
      facilityId,
      privateKey: sealJson(secret, keys.privateKeyPem),
      certificate: keys.certificatePem,
      certificateExpiresAt: keys.expiresAt,
      registryCertMatches: null,
      lastError: null,
    }
    const row = existing
      ? await this.prisma.nhcxParticipant.update({ where: { branchId }, data: { ...data, updatedById: actorUserId }, select: PARTICIPANT_SELECT })
      : await this.prisma.nhcxParticipant.create({ data: { ...data, orgId: access.orgId, branchId, createdById: actorUserId }, select: PARTICIPANT_SELECT })
    await this.audit.record({ action: existing ? 'nhcx.key.replaced' : 'nhcx.key.created', entityType: 'nhcx_participant', entityId: row.id, orgId: access.orgId, actorUserId, details: { branchId, facilityId } }, client)
    return this.view(row)
  }

  // The participant code NHCX issued when the certificate was registered. Null removes it, which stops NHCX sending.
  async setCode(access: AccessContext, branchId: string, code: string | null, actorUserId: string, client: ClientInfo) {
    await this.branchFacility(access, branchId)
    const existing = await this.prisma.nhcxParticipant.findFirst({ where: { branchId, orgId: access.orgId }, select: { id: true } })
    if (!existing) throw notFound('Make this branch’s NHCX key first.')
    if (code !== null && !isParticipantCode(code)) throw unprocessable('INVALID_PARTICIPANT_CODE', 'Enter the participant code as NHCX issued it, for example 1000004446@hcx.')
    try {
      const row = await this.prisma.nhcxParticipant.update({
        where: { id: existing.id },
        data: { participantCode: code, registryStatus: null, registryEndpoint: null, registryCertMatches: null, lastCheckedAt: null, lastError: null, updatedById: actorUserId },
        select: PARTICIPANT_SELECT,
      })
      await this.audit.record({ action: 'nhcx.participant.code_set', entityType: 'nhcx_participant', entityId: row.id, orgId: access.orgId, actorUserId, details: { branchId, participantCode: code } }, client)
      return this.view(row)
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict('PARTICIPANT_CODE_IN_USE', 'Another branch already uses this participant code.')
      throw error
    }
  }

  // Asks NHCX's registry what it holds for the branch: its status, the endpoint it will call, and whether the
  // certificate there is ours. Nothing here changes NHCX.
  async check(access: AccessContext, branchId: string, actorUserId: string, client: ClientInfo) {
    await this.branchFacility(access, branchId)
    const row = await this.prisma.nhcxParticipant.findFirst({ where: { branchId, orgId: access.orgId }, select: { id: true, participantCode: true, certificate: true } })
    if (!row) throw notFound('Make this branch’s NHCX key first.')
    if (!row.participantCode) throw unprocessable('PARTICIPANT_CODE_REQUIRED', 'Enter the participant code NHCX issued first.')
    const now = new Date()
    let data
    try {
      const found = await this.client.participant(row.participantCode)
      data = found
        ? {
            registryStatus: clip(found.status ?? 'unknown', 40),
            registryEndpoint: found.endpointUrl ? clip(found.endpointUrl, 500) : null,
            registryCertMatches: sameKey(readPublicKey(found.encryptionCert), new X509Certificate(row.certificate).publicKey),
            lastError: null,
          }
        : { registryStatus: 'not_found', registryEndpoint: null, registryCertMatches: null, lastError: 'NHCX has no participant with this code.' }
    } catch (error) {
      if (!(error instanceof NhcxError)) throw error
      data = { lastError: clip(`${error.code}: ${error.message}`, 500) }
    }
    const updated = await this.prisma.nhcxParticipant.update({ where: { id: row.id }, data: { ...data, lastCheckedAt: now }, select: PARTICIPANT_SELECT })
    await this.audit.record({ action: 'nhcx.participant.checked', entityType: 'nhcx_participant', entityId: row.id, orgId: access.orgId, actorUserId, details: { branchId, registryStatus: updated.registryStatus, error: updated.lastError ? true : false } }, client)
    return this.view(updated)
  }

  async certificate(access: AccessContext, branchId: string) {
    await this.branchFacility(access, branchId)
    const row = await this.prisma.nhcxParticipant.findFirst({ where: { branchId, orgId: access.orgId }, select: { certificate: true, facilityId: true } })
    if (!row) throw notFound('Make this branch’s NHCX key first.')
    return { fileName: `nhcx-${row.facilityId}.pem`, pem: row.certificate }
  }

  // An insurer's or TPA's NHCX participant code. Null keeps its claims manual.
  async setPartnerCode(access: AccessContext, partnerId: string, code: string | null, actorUserId: string, client: ClientInfo) {
    if (code !== null && !isParticipantCode(code)) throw unprocessable('INVALID_PARTICIPANT_CODE', 'Enter the participant code as NHCX lists it, for example 1000003538@hcx.')
    const partner = await this.prisma.insurancePartner.findFirst({ where: { id: partnerId, orgId: access.orgId }, select: { id: true } })
    if (!partner) throw notFound('Insurance partner not found.')
    try {
      const row = await this.prisma.insurancePartner.update({ where: { id: partner.id }, data: { nhcxCode: code }, select: { id: true, name: true, type: true, active: true, nhcxCode: true } })
      await this.audit.record({ action: 'nhcx.partner.code_set', entityType: 'insurance_partner', entityId: row.id, orgId: access.orgId, actorUserId, details: { nhcxCode: code } }, client)
      return row
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict('PARTICIPANT_CODE_IN_USE', 'Another insurer or TPA already has this participant code.')
      throw error
    }
  }

  // ─── For the message service ────────────────────────────────────────────────

  // The branch's participant, ready to send: it has a code and a key.
  async sender(orgId: string, branchId: string) {
    const row = await this.prisma.nhcxParticipant.findFirst({ where: { orgId, branchId }, select: { participantCode: true } })
    if (!row) throw unprocessable('NHCX_NOT_SET_UP', 'This branch has no NHCX key yet. Set it up under ABDM & NHCX.')
    if (!row.participantCode) throw unprocessable('PARTICIPANT_CODE_REQUIRED', 'This branch has no NHCX participant code yet.')
    return row.participantCode
  }

  // Our participant a message is addressed to, with its private key.
  async recipient(code: string) {
    const row = await this.prisma.nhcxParticipant.findUnique({ where: { participantCode: code }, select: { orgId: true, branchId: true, privateKey: true } })
    if (!row) return null
    const secret = this.requireKey()
    return { orgId: row.orgId, branchId: row.branchId, key: privateKeyFrom(openJson<string>(secret, row.privateKey)) }
  }
}
