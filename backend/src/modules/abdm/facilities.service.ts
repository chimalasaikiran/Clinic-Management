import { randomUUID } from 'node:crypto'
import { Injectable } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, notFound, unprocessable } from '../../common/errors/app-error'
import { RateLimitService } from '../../common/security/rate-limit.service'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { PrismaService } from '../../database/prisma.service'
import { isUniqueViolation } from '../../database/prisma-errors'
import { AbdmError } from './abdm.logic'
import { AbdmGateway } from './gateway.client'
import { AbdmTransactionsService } from './transactions.service'

export interface FacilityInput {
  facilityId: string
  hipEnabled: boolean
  hiuEnabled: boolean
  // MSG91 flow id of the DLT template for the patient-started linking code; left out, the saved one is kept.
  linkOtpTemplateRef?: string | null
}

// What is built, stated plainly. A milestone is "sandbox verified" only after its NHA test cases have passed against
// the ABDM sandbox, and "approved" only after ABDM grants production access. Updated as each phase lands.
export const MILESTONES = [
  { id: 'foundation', title: 'ABDM connection, callbacks and transaction log', status: 'built', note: 'Built. Not yet run against the ABDM sandbox: sandbox credentials are needed.' },
  { id: 'M1', title: 'ABHA creation, verification and Scan & Share', status: 'built', note: 'Built: ABHA creation by Aadhaar OTP, verification, linking with history, and Scan & Share counters. Not yet run against the ABDM sandbox.' },
  { id: 'M2', title: 'Sharing records as a Health Information Provider (HIP)', status: 'partial', note: 'Built: linking signed visits to verified ABHA addresses, patient-started linking with a code sent through the clinic’s MSG91 channel, and sharing consultations, prescriptions, reviewed results and vitals under a patient’s consent, encrypted for the requester, with every disclosure logged; staff see links, consents and disclosures on the patient record. PDF versions of the records are not built. Not yet run against the ABDM sandbox.' },
  { id: 'M3', title: 'Requesting records as a Health Information User (HIU)', status: 'partial', note: 'Built: doctors request a patient’s records with consent, and what other facilities send is decrypted, kept encrypted and erased on the consent’s erase date or when the patient revokes it; doctors request and read them from the patient’s chart. Patients see, in the patient app, who was sent their records and what the clinic asked for. Not yet run against the ABDM sandbox.' },
  { id: 'M4', title: 'Facility (HFR) and professional (HPR) registries', status: 'partial', note: 'Clinic OS reads whether a branch’s HFR facility is linked to it. Registering facilities and professionals is done on the ABDM portals.' },
  { id: 'NHCX', title: 'National Health Claims Exchange', status: 'partial', note: 'Built: each branch’s NHCX key and certificate, its participant code, insurers’ participant codes, and sending and receiving encrypted messages. Eligibility checks, pre-authorisation and cashless claims go through NHCX, and a claim’s status follows the insurer’s answers. Staff answer insurers’ questions with the claim’s documents, and payment notices are acknowledged and record the settlement. All of it is on the claim, policy and ABDM & NHCX screens. Not yet run against the NHCX sandbox.' },
] as const

interface BridgeService {
  id: string
  name: string | null
  types: string[]
  active: boolean | null
}

// GET /api/hiecm/gateway/v3/bridge-services answers { bridge: {...}, services: [{ id, name, types, active, ... }] }, or 204
// when nothing is registered against the bridge yet.
export function readBridgeServices(body: unknown): { bridge: { url: string | null; active: boolean | null; blocklisted: boolean | null } | null; services: BridgeService[] } {
  const record = (body ?? {}) as { bridge?: Record<string, unknown>; services?: unknown }
  const bridge = record.bridge && typeof record.bridge === 'object'
    ? {
        url: typeof record.bridge.url === 'string' ? record.bridge.url : null,
        active: typeof record.bridge.active === 'boolean' ? record.bridge.active : null,
        blocklisted: typeof record.bridge.blocklisted === 'boolean' ? record.bridge.blocklisted : null,
      }
    : null
  const services = Array.isArray(record.services)
    ? record.services.flatMap((entry): BridgeService[] => {
        if (!entry || typeof entry !== 'object' || typeof (entry as { id?: unknown }).id !== 'string') return []
        const item = entry as { id: string; name?: unknown; types?: unknown; active?: unknown }
        return [{
          id: item.id,
          name: typeof item.name === 'string' ? item.name : null,
          types: Array.isArray(item.types) ? item.types.filter((type): type is string => typeof type === 'string').map((type) => type.toUpperCase()) : [],
          active: typeof item.active === 'boolean' ? item.active : null,
        }]
      })
    : []
  return { bridge, services }
}

const sameUrl = (a: string | null, b: string | null) => Boolean(a && b && a.replace(/\/+$/, '').toLowerCase() === b.replace(/\/+$/, '').toLowerCase())

@Injectable()
export class AbdmFacilitiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
    private readonly transactions: AbdmTransactionsService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
  ) {}

  async status(access: AccessContext) {
    const s = this.gateway.settings
    const [branches, counts] = await Promise.all([
      this.prisma.branch.findMany({
        where: { orgId: access.orgId, ...(access.branchScope === 'all' ? {} : { id: { in: [...access.branchScope] } }) },
        orderBy: [{ isPrimary: 'desc' }, { name: 'asc' }],
        select: {
          id: true, code: true, name: true, city: true, status: true,
          abdmFacility: {
            select: {
              facilityId: true, hipEnabled: true, hiuEnabled: true, abdmName: true, linkedAsHip: true, linkedAsHiu: true, abdmActive: true,
              lastCheckedAt: true, lastError: true, linkOtpTemplateRef: true, version: true, updatedAt: true,
            },
          },
        },
      }),
      this.transactions.counts(access.orgId),
    ])
    return {
      platform: {
        configured: s.configured,
        environment: s.environment,
        gatewayUrl: s.gatewayUrl,
        bridgeUrl: s.bridgeUrl,
        encryptionReady: Boolean(s.key),
        workerEnabled: s.workerEnabled,
        retentionDays: s.retentionDays,
        // Production access is granted by ABDM after its functional tests and security audit; nothing here can claim it.
        productionApproved: false,
      },
      milestones: MILESTONES,
      counts,
      branches: branches.map(({ abdmFacility, ...branch }) => ({ ...branch, facility: abdmFacility })),
    }
  }

  async save(access: AccessContext, branchId: string, input: FacilityInput, actorUserId: string, client: ClientInfo) {
    const branch = await this.prisma.branch.findFirst({ where: { id: branchId, orgId: access.orgId }, select: { id: true } })
    if (!branch) throw notFound('Branch not found.')
    if (!input.hipEnabled && !input.hiuEnabled) throw unprocessable('ABDM_ROLE_REQUIRED', 'Choose whether this branch shares records (HIP), requests records (HIU), or both.')
    const existing = await this.prisma.abdmFacility.findUnique({ where: { branchId } })
    // A different facility ID is a different facility: what ABDM reported about the old one no longer applies.
    const reset = !existing || existing.facilityId !== input.facilityId
      ? { abdmName: null, linkedAsHip: false, linkedAsHiu: false, abdmActive: null, lastCheckedAt: null, lastError: null }
      : {}
    try {
      const row = existing
        ? await this.prisma.abdmFacility.update({ where: { id: existing.id }, data: { ...input, ...reset, updatedById: actorUserId, version: { increment: 1 } } })
        : await this.prisma.abdmFacility.create({ data: { ...input, orgId: access.orgId, branchId, createdById: actorUserId } })
      await this.audit.record({
        action: existing ? 'abdm.facility.updated' : 'abdm.facility.added',
        entityType: 'abdm_facility',
        entityId: row.id,
        orgId: access.orgId,
        actorUserId,
        details: { branchId, facilityId: input.facilityId, hipEnabled: input.hipEnabled, hiuEnabled: input.hiuEnabled, previousFacilityId: existing?.facilityId ?? null },
      }, client)
    } catch (error) {
      // Callbacks are routed by facility ID, so one facility can belong to one branch only, across every clinic.
      // Which clinic holds it is not revealed.
      if (isUniqueViolation(error)) throw conflict('ABDM_FACILITY_IN_USE', 'This HFR facility ID is already registered in Clinic OS. Check the ID, or contact support if this facility is yours.')
      throw error
    }
    return this.status(access)
  }

  async remove(access: AccessContext, branchId: string, actorUserId: string, client: ClientInfo) {
    const existing = await this.prisma.abdmFacility.findFirst({ where: { branchId, orgId: access.orgId } })
    if (!existing) throw notFound('This branch has no ABDM facility.')
    await this.prisma.abdmFacility.delete({ where: { id: existing.id } })
    await this.audit.record({ action: 'abdm.facility.removed', entityType: 'abdm_facility', entityId: existing.id, orgId: access.orgId, actorUserId, details: { branchId, facilityId: existing.facilityId } }, client)
    return this.status(access)
  }

  // Asks ABDM, live, whether our credentials work, which URL our bridge is registered with, and which of this clinic's
  // facilities are linked to it and for which roles. Only this clinic's facilities are read from the answer: the
  // bridge also serves other clinics.
  async check(access: AccessContext, actorUserId: string, client: ClientInfo) {
    await this.limits.consume({ name: 'abdm.check', max: 6, windowSeconds: 60 }, access.orgId)
    const s = this.gateway.settings
    const checkedAt = new Date()
    const result = {
      checkedAt,
      gateway: { ok: false, errorCode: null as string | null, error: null as string | null },
      bridge: { registered: false, urlMatches: false, active: null as boolean | null, blocklisted: null as boolean | null },
    }
    if (!s.configured) {
      result.gateway.errorCode = 'ABDM_NOT_CONFIGURED'
      result.gateway.error = 'ABDM is not connected on this server: ABDM_CLIENT_ID and ABDM_CLIENT_SECRET are not set.'
      return { ...result, status: await this.status(access) }
    }

    const path = '/api/hiecm/gateway/v3/bridge-services'
    // Chosen before the call, so a failed call is recorded under the REQUEST-ID ABDM saw.
    const requestId = randomUUID()
    try {
      const response = await this.gateway.send({ method: 'GET', path, requestId })
      const { bridge, services } = readBridgeServices(response.status === 204 ? null : response.body)
      result.gateway.ok = true
      result.bridge = { registered: Boolean(bridge?.url), urlMatches: sameUrl(bridge?.url ?? null, s.bridgeUrl), active: bridge?.active ?? null, blocklisted: bridge?.blocklisted ?? null }

      const facilities = await this.prisma.abdmFacility.findMany({ where: { orgId: access.orgId }, select: { id: true, facilityId: true } })
      for (const facility of facilities) {
        const service = services.find((entry) => entry.id === facility.facilityId)
        await this.prisma.abdmFacility.update({
          where: { id: facility.id },
          data: {
            abdmName: service?.name?.slice(0, 200) ?? null,
            linkedAsHip: Boolean(service?.types.includes('HIP')),
            linkedAsHiu: Boolean(service?.types.includes('HIU')),
            abdmActive: service ? service.active : null,
            lastCheckedAt: checkedAt,
            lastError: service ? null : 'Not linked to Clinic OS in ABDM yet.',
          },
        })
      }
      await this.transactions.record({ orgId: access.orgId, operation: 'gateway.bridge-services', method: 'GET', path, requestId, ok: true, httpStatus: response.status, createdById: actorUserId })
    } catch (error) {
      if (!(error instanceof AbdmError)) throw error
      result.gateway.errorCode = error.code
      result.gateway.error = error.kind === 'auth' ? 'ABDM refused the client ID and secret for this environment.' : error.message
      await this.transactions.record({ orgId: access.orgId, operation: 'gateway.bridge-services', method: 'GET', path, requestId, ok: false, httpStatus: error.httpStatus, errorCode: error.code, errorMessage: result.gateway.error, createdById: actorUserId })
    }
    await this.audit.record({ action: 'abdm.connection.checked', entityType: 'abdm', orgId: access.orgId, actorUserId, details: { ok: result.gateway.ok, errorCode: result.gateway.errorCode } }, client)
    return { ...result, status: await this.status(access) }
  }
}
