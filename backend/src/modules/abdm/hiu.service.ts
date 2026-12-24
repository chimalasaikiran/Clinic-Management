import { randomBytes } from 'node:crypto'
import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, notFound, unprocessable } from '../../common/errors/app-error'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { PrismaService } from '../../database/prisma.service'
import type { Prisma } from '../../generated/prisma/client'
import { CareScopeService } from '../scheduling/care-scope.service'
import { callbackError, clip } from './abdm.logic'
import { AbdmCallbackHandlers, ReceivedCallback } from './callback-handlers'
import { decrypt, FideliusError, generateKeys } from './fidelius'
import { AbdmGateway } from './gateway.client'
import {
  checksumMatches, consentRequestBody, contentHash, DATA_WAIT_MS, HI_TYPES, KEY_VALID_MS, MAX_KEEP_DAYS, MAX_RANGE_YEARS, pagesComplete, PURPOSE,
  pushTokenHash, readConsentNews, readConsentRequestId, readDataRequestAnswer, readFetchedConsent, readPushedPage, summariseBundle,
} from './hiu.logic'
import { openJson, sealJson } from './sealed'
import { AbdmTransactionsService } from './transactions.service'

export const HIU_ON_INIT_PATH = '/api/v3/hiu/consent/request/on-init'
export const HIU_ON_STATUS_PATH = '/api/v3/hiu/consent/request/on-status'
export const HIU_NOTIFY_PATH = '/api/v3/hiu/consent/request/notify'
export const HIU_ON_FETCH_PATH = '/api/v3/hiu/consent/on-fetch'
export const HIU_ON_REQUEST_PATH = '/api/v3/hiu/health-information/on-request'
// Where other facilities push records, under the bridge URL. The last segment is a one-off secret per data request.
export const DATA_PUSH_ROUTE = 'hiu/data-push'

const SWEEP_MS = 30_000
const BATCH = 20
const DAY_MS = 24 * 60 * 60_000
const SETTLED_UNANSWERED = ['failed', 'timed_out'] as const
const OPEN_REQUEST = ['requested', 'awaiting_patient'] as const

export interface ConsentRequestInput {
  branchId: string
  hiTypes: string[]
  dateFrom: Date
  dateTo: Date
  keepDays: number
}

interface OurKeys {
  privateKey: string
  nonce: string
}

export interface PushOutcome {
  status: 202 | 400 | 404
  message?: string
}

// Requesting a patient's records from other facilities (M3). A doctor asks; the patient approves in their PHR app;
// ABDM sends a consent artefact per facility that holds records. Each artefact is fetched, then its data requested with
// a fresh key pair and a push address that carries a one-off secret. Pushed documents are decrypted, checked, sealed
// with Clinic OS's own key and kept until the consent's erase date, or until the patient revokes it.
@Injectable()
export class AbdmHiuService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('AbdmHiu')
  private timer: NodeJS.Timeout | null = null
  private running = false

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
    private readonly transactions: AbdmTransactionsService,
    private readonly handlers: AbdmCallbackHandlers,
    private readonly careScope: CareScopeService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.handlers.register(HIU_ON_INIT_PATH, (callback) => this.onInit(callback))
    this.handlers.register(HIU_ON_STATUS_PATH, (callback) => this.onNews(callback, 'status'))
    this.handlers.register(HIU_NOTIFY_PATH, (callback) => this.onNews(callback, 'notify'))
    this.handlers.register(HIU_ON_FETCH_PATH, (callback) => this.onFetched(callback))
    this.handlers.register(HIU_ON_REQUEST_PATH, (callback) => this.onDataRequested(callback))
    const { workerEnabled, configured, key } = this.gateway.settings
    if (!workerEnabled || !configured || !key) return
    this.timer = setInterval(() => void this.tick(), SWEEP_MS)
    this.timer.unref()
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer)
  }

  private async tick() {
    if (this.running) return
    this.running = true
    try {
      await this.sweep()
    } catch (error) {
      this.logger.error({ err: error }, 'ABDM record request sweep failed')
    } finally {
      this.running = false
    }
  }

  private get key() {
    return this.gateway.settings.key!
  }

  // ─── Asking ──────────────────────────────────────────────────────────────────

  async request(access: AccessContext, userId: string, patientId: string, input: ConsentRequestInput, client: ClientInfo) {
    await this.visiblePatient(access, patientId)
    const { configured, key } = this.gateway.settings
    if (!configured || !key) throw unprocessable('ABDM_NOT_CONFIGURED', 'ABDM is not connected on this server, so records cannot be requested yet.')
    if (access.branchScope !== 'all' && !access.branchScope.includes(input.branchId)) throw notFound('Branch not found.')

    const facility = await this.prisma.abdmFacility.findFirst({ where: { orgId: access.orgId, branchId: input.branchId }, select: { facilityId: true, hiuEnabled: true } })
    if (!facility?.hiuEnabled) throw unprocessable('HIU_NOT_ENABLED', 'This branch is not set up to request records through ABDM. An administrator can turn it on in ABDM settings.')

    const link = await this.prisma.patientAbhaLink.findFirst({ where: { orgId: access.orgId, patientId, unlinkedAt: null }, select: { abhaAddress: true } })
    if (!link?.abhaAddress) throw unprocessable('ABHA_ADDRESS_REQUIRED', 'Link the patient’s verified ABHA address before requesting their records.')

    const staff = await this.prisma.staffMember.findFirst({ where: { orgId: access.orgId, membershipId: access.membershipId }, select: { fullName: true, councilNumber: true } })
    if (!staff?.councilNumber?.trim()) {
      throw unprocessable('REGISTRATION_REQUIRED', 'ABDM needs the requesting doctor’s medical council registration number. Add it to your staff profile first.')
    }

    const now = new Date()
    const unknownTypes = input.hiTypes.filter((type) => !(HI_TYPES as readonly string[]).includes(type))
    if (!input.hiTypes.length || unknownTypes.length) throw unprocessable('HI_TYPES_INVALID', 'Choose at least one record type.')
    if (input.dateFrom.getTime() >= input.dateTo.getTime()) throw unprocessable('DATE_RANGE_INVALID', 'The start date must be before the end date.')
    if (input.dateTo.getTime() > now.getTime() + DAY_MS) throw unprocessable('DATE_RANGE_INVALID', 'The end date cannot be in the future.')
    if (input.dateFrom.getTime() < now.getTime() - MAX_RANGE_YEARS * 366 * DAY_MS) throw unprocessable('DATE_RANGE_INVALID', `Records can be requested for at most the last ${MAX_RANGE_YEARS} years.`)
    if (!Number.isInteger(input.keepDays) || input.keepDays < 1 || input.keepDays > MAX_KEEP_DAYS) throw unprocessable('KEEP_DAYS_INVALID', `Records can be kept for 1 to ${MAX_KEEP_DAYS} days.`)
    const eraseAt = new Date(now.getTime() + input.keepDays * DAY_MS)

    const open = await this.prisma.abdmConsentRequest.findFirst({ where: { orgId: access.orgId, patientId, facilityId: facility.facilityId, status: { in: [...OPEN_REQUEST] } }, select: { id: true } })
    if (open) throw conflict('REQUEST_OPEN', 'A request for this patient is already waiting for their approval.')

    const row = await this.prisma.transaction(async (tx) => {
      const created = await tx.abdmConsentRequest.create({
        data: {
          orgId: access.orgId, branchId: input.branchId, facilityId: facility.facilityId, patientId, abhaAddress: link.abhaAddress!, requestedById: userId,
          requesterName: staff.fullName, requesterRegNo: staff.councilNumber!.trim(), purposeCode: PURPOSE.code, hiTypes: input.hiTypes,
          dateFrom: input.dateFrom, dateTo: input.dateTo, eraseAt,
        },
        select: { id: true },
      })
      const call = await this.transactions.enqueue({
        orgId: access.orgId, branchId: input.branchId, facilityId: facility.facilityId, operation: 'hiu.consent.init', method: 'POST',
        path: '/api/hiecm/consent/v3/request/init', headers: { 'X-HIU-ID': facility.facilityId }, createdById: userId,
        body: consentRequestBody({ facilityId: facility.facilityId, abhaAddress: link.abhaAddress!, hiTypes: input.hiTypes, dateFrom: input.dateFrom, dateTo: input.dateTo, eraseAt, requesterName: staff.fullName, requesterRegNo: staff.councilNumber!.trim() }, now),
      }, tx)
      await tx.abdmConsentRequest.update({ where: { id: created.id }, data: { transactionId: call.id } })
      await this.audit.record({ action: 'abdm.consent.requested', entityType: 'patient', entityId: patientId, orgId: access.orgId, actorUserId: userId, details: { requestId: created.id, hiTypes: input.hiTypes } }, client, tx)
      return created
    })
    return this.requestView(access.orgId, row.id)
  }

  // Asks ABDM where a request stands, for when a notification seems to have been missed.
  async checkStatus(access: AccessContext, userId: string, id: string) {
    const row = await this.ownRequest(access, id)
    if (!row.consentRequestId || !['awaiting_patient', 'granted'].includes(row.status)) {
      throw unprocessable('STATUS_NOT_AVAILABLE', 'ABDM has not given this request an id yet, or it has already ended.')
    }
    const call = await this.transactions.enqueue({
      orgId: row.orgId, branchId: row.branchId, facilityId: row.facilityId, operation: 'hiu.consent.status', method: 'POST',
      path: '/api/hiecm/consent/v3/request/status', headers: { 'X-HIU-ID': row.facilityId }, createdById: userId,
      body: { consentRequestId: row.consentRequestId },
    })
    await this.prisma.abdmConsentRequest.update({ where: { id: row.id }, data: { statusTransactionId: call.id } })
    return this.requestView(row.orgId, row.id)
  }

  // Asks the facility again for the records under a granted consent, for example after a transfer failed.
  async refetch(access: AccessContext, artefactId: string) {
    const artefact = await this.prisma.abdmConsentArtefact.findFirst({ where: { id: artefactId, orgId: access.orgId }, select: { id: true, status: true, eraseAt: true, dataStatus: true, request: { select: { id: true, patientId: true } } } })
    if (!artefact) throw notFound('Consent not found.')
    await this.visiblePatient(access, artefact.request.patientId)
    if (artefact.status !== 'granted' || (artefact.eraseAt && artefact.eraseAt.getTime() <= Date.now())) throw unprocessable('CONSENT_NOT_ACTIVE', 'This consent is no longer active.')
    if (artefact.dataStatus === 'requested' || artefact.dataStatus === 'receiving') throw conflict('DATA_REQUEST_OPEN', 'The records are already on their way.')
    await this.requestData(artefact.id, new Date())
    return this.requestView(access.orgId, artefact.request.id)
  }

  // ─── ABDM's answers about the request ────────────────────────────────────────

  async onInit(callback: ReceivedCallback) {
    if (!callback.transactionId) return
    const row = await this.prisma.abdmConsentRequest.findFirst({ where: { orgId: callback.orgId, transactionId: callback.transactionId }, select: { id: true, status: true } })
    if (!row || row.status !== 'requested') return
    const error = callbackError(callback.body)
    const consentRequestId = readConsentRequestId(callback.body)
    if (error || !consentRequestId) {
      await this.prisma.abdmConsentRequest.update({
        where: { id: row.id },
        data: { status: 'failed', errorCode: clip(error?.code ?? 'NO_REQUEST_ID', 60), errorMessage: clip(error?.message ?? 'ABDM did not give the request an id.', 500) },
      })
      return
    }
    await this.prisma.abdmConsentRequest.update({ where: { id: row.id }, data: { status: 'awaiting_patient', consentRequestId } })
  }

  // The patient's decision, sent by ABDM (notify), or read back on request (on-status).
  async onNews(callback: ReceivedCallback, source: 'notify' | 'status') {
    if (source === 'status' && callbackError(callback.body)) return
    const news = readConsentNews(callback.body)
    if ('problem' in news) {
      this.logger.warn({ callbackId: callback.id, problem: news.problem }, 'Consent request news could not be read')
      return
    }
    const row = await this.prisma.abdmConsentRequest.findFirst({
      where: source === 'status' && callback.transactionId
        ? { orgId: callback.orgId, statusTransactionId: callback.transactionId }
        : { orgId: callback.orgId, facilityId: callback.facilityId, consentRequestId: news.consentRequestId ?? '' },
      select: { id: true, orgId: true, branchId: true, facilityId: true, status: true },
    })
    if (!row) {
      this.logger.warn({ callbackId: callback.id }, 'Consent request news for a request that is not ours')
      return
    }
    const now = new Date()

    if (news.status === 'REQUESTED') {
      await this.prisma.abdmConsentRequest.updateMany({ where: { id: row.id, status: 'requested' }, data: { status: 'awaiting_patient' } })
    } else if (news.status === 'DENIED') {
      await this.prisma.abdmConsentRequest.updateMany({ where: { id: row.id, status: { in: [...OPEN_REQUEST] } }, data: { status: 'denied', decidedAt: now } })
    } else if (news.status === 'GRANTED') {
      await this.prisma.abdmConsentRequest.updateMany({ where: { id: row.id, status: { in: [...OPEN_REQUEST] } }, data: { status: 'granted', decidedAt: now } })
      for (const consentId of news.artefactIds) await this.fetchArtefact(row, consentId)
    } else {
      await this.endArtefacts(row.id, news.artefactIds, news.status === 'REVOKED' ? 'revoked' : 'expired', now)
    }

    if (source === 'notify' && news.artefactIds.length) {
      await this.transactions.enqueue({
        orgId: row.orgId, branchId: row.branchId, facilityId: row.facilityId, operation: 'hiu.consent.on-notify', method: 'POST',
        path: '/api/hiecm/consent/v3/request/hiu/on-notify', headers: { 'X-HIU-ID': row.facilityId }, expectsCallback: false,
        body: { acknowledgement: news.artefactIds.map((consentId) => ({ status: 'OK', consentId })), response: { requestId: callback.requestId } },
      })
    }
  }

  private async fetchArtefact(row: { id: string; orgId: string; branchId: string; facilityId: string }, consentId: string) {
    const existing = await this.prisma.abdmConsentArtefact.findUnique({ where: { facilityId_consentId: { facilityId: row.facilityId, consentId } }, select: { id: true, requestRowId: true } })
    if (existing) return
    await this.prisma.transaction(async (tx) => {
      const artefact = await tx.abdmConsentArtefact.create({ data: { orgId: row.orgId, requestRowId: row.id, facilityId: row.facilityId, consentId }, select: { id: true } })
      const call = await this.transactions.enqueue({
        orgId: row.orgId, branchId: row.branchId, facilityId: row.facilityId, operation: 'hiu.consent.fetch', method: 'POST',
        path: '/api/hiecm/consent/v3/fetch', headers: { 'X-HIU-ID': row.facilityId }, body: { consentId },
      }, tx)
      await tx.abdmConsentArtefact.update({ where: { id: artefact.id }, data: { fetchTransactionId: call.id } })
    })
  }

  // A revoked or expired consent: the records received under it are deleted at once.
  private async endArtefacts(requestRowId: string, consentIds: string[], status: 'revoked' | 'expired', now: Date) {
    const where: Prisma.AbdmConsentArtefactWhereInput = { requestRowId, status: { in: ['fetching', 'granted'] }, ...(consentIds.length ? { consentId: { in: consentIds } } : {}) }
    const ended = await this.prisma.abdmConsentArtefact.findMany({ where, select: { id: true } })
    await this.prisma.transaction(async (tx) => {
      if (ended.length) {
        const ids = ended.map((artefact) => artefact.id)
        await tx.abdmReceivedRecord.deleteMany({ where: { artefactId: { in: ids } } })
        await tx.abdmConsentArtefact.updateMany({ where: { id: { in: ids } }, data: { status, endedAt: now, keyMaterial: null, pushTokenHash: null } })
      }
      const live = await tx.abdmConsentArtefact.count({ where: { requestRowId, status: { in: ['fetching', 'granted'] } } })
      if (!live) await tx.abdmConsentRequest.updateMany({ where: { id: requestRowId, status: { in: ['granted', ...OPEN_REQUEST] } }, data: { status, decidedAt: now } })
    })
  }

  async onFetched(callback: ReceivedCallback) {
    if (!callback.transactionId) return
    const artefact = await this.prisma.abdmConsentArtefact.findFirst({ where: { orgId: callback.orgId, fetchTransactionId: callback.transactionId }, select: { id: true, consentId: true, status: true, requestRowId: true } })
    if (!artefact || artefact.status !== 'fetching') return
    const error = callbackError(callback.body)
    const fetched = readFetchedConsent(callback.body)
    if (error || 'problem' in fetched || fetched.consentId !== artefact.consentId) {
      await this.prisma.abdmConsentArtefact.update({
        where: { id: artefact.id },
        data: { status: 'failed', errorCode: clip(error?.code ?? 'CONSENT_UNREADABLE', 60), errorMessage: clip(error?.message ?? 'The consent ABDM sent could not be read.', 500) },
      })
      return
    }
    if (fetched.status === 'REVOKED' || fetched.status === 'EXPIRED') return this.endArtefacts(artefact.requestRowId, [artefact.consentId], fetched.status === 'REVOKED' ? 'revoked' : 'expired', new Date())
    if (!fetched.dateFrom || !fetched.dateTo || !fetched.eraseAt) {
      await this.prisma.abdmConsentArtefact.update({ where: { id: artefact.id }, data: { status: 'failed', errorCode: 'CONSENT_INCOMPLETE', errorMessage: 'The consent had no dates or erase date.' } })
      return
    }
    await this.prisma.abdmConsentArtefact.update({
      where: { id: artefact.id },
      data: {
        status: 'granted', hipId: fetched.hipId, hipName: fetched.hipName, hiTypes: fetched.hiTypes, careContexts: fetched.careContexts,
        dateFrom: fetched.dateFrom, dateTo: fetched.dateTo, eraseAt: fetched.eraseAt, detail: sealJson(this.key, fetched.detail), signature: fetched.signature,
      },
    })
    // The records are asked for at once: the doctor requested them to see them.
    if (fetched.eraseAt.getTime() > Date.now()) await this.requestData(artefact.id, new Date())
  }

  // ─── Asking for the data ─────────────────────────────────────────────────────

  private async requestData(artefactId: string, now: Date) {
    const artefact = await this.prisma.abdmConsentArtefact.findUniqueOrThrow({
      where: { id: artefactId },
      select: { id: true, orgId: true, facilityId: true, consentId: true, dateFrom: true, dateTo: true, request: { select: { branchId: true } } },
    })
    const { bridgeUrl } = this.gateway.settings
    if (!bridgeUrl || !artefact.dateFrom || !artefact.dateTo) {
      await this.prisma.abdmConsentArtefact.update({ where: { id: artefact.id }, data: { dataStatus: 'failed', errorCode: 'BRIDGE_URL_MISSING', errorMessage: 'PUBLIC_API_URL is not set, so there is no address for the records to be pushed to.' } })
      return
    }
    const keys = generateKeys()
    const token = randomBytes(32).toString('base64url')
    await this.prisma.transaction(async (tx) => {
      const call = await this.transactions.enqueue({
        orgId: artefact.orgId, branchId: artefact.request.branchId, facilityId: artefact.facilityId, operation: 'hiu.data.request', method: 'POST',
        path: '/api/hiecm/data-flow/v3/health-information/request', headers: { 'X-HIU-ID': artefact.facilityId },
        body: {
          hiRequest: {
            consent: { id: artefact.consentId },
            dateRange: { from: artefact.dateFrom!.toISOString(), to: artefact.dateTo!.toISOString() },
            dataPushUrl: `${bridgeUrl}/${DATA_PUSH_ROUTE}/${token}`,
            keyMaterial: {
              cryptoAlg: 'ECDH',
              curve: 'Curve25519',
              dhPublicKey: { expiry: new Date(now.getTime() + KEY_VALID_MS).toISOString(), parameters: 'Curve25519/32byte random key', keyValue: keys.publicKey },
              nonce: keys.nonce,
            },
          },
        },
      }, tx)
      await tx.abdmConsentArtefact.update({
        where: { id: artefact.id },
        data: {
          dataStatus: 'requested', dataTransactionId: call.id, abdmTransactionId: null, keyMaterial: sealJson(this.key, { privateKey: keys.privateKey, nonce: keys.nonce } satisfies OurKeys),
          pushTokenHash: pushTokenHash(token), pageCount: null, pagesReceived: [], dataRequestedAt: now, receivedAt: null, errorCode: null, errorMessage: null,
        },
      })
    })
  }

  async onDataRequested(callback: ReceivedCallback) {
    if (!callback.transactionId) return
    const artefact = await this.prisma.abdmConsentArtefact.findFirst({ where: { orgId: callback.orgId, dataTransactionId: callback.transactionId }, select: { id: true, dataStatus: true } })
    if (!artefact || (artefact.dataStatus !== 'requested' && artefact.dataStatus !== 'receiving')) return
    const error = callbackError(callback.body)
    const answer = readDataRequestAnswer(callback.body)
    if (error || answer.sessionStatus === 'ERRORED') {
      await this.prisma.abdmConsentArtefact.update({
        where: { id: artefact.id },
        data: { dataStatus: 'failed', keyMaterial: null, pushTokenHash: null, errorCode: clip(error?.code ?? 'DATA_REQUEST_REFUSED', 60), errorMessage: clip(error?.message ?? 'ABDM refused the request for records.', 500) },
      })
      return
    }
    // The first page may arrive before this answer is processed; it records the transaction id itself.
    if (answer.transactionId) await this.prisma.abdmConsentArtefact.updateMany({ where: { id: artefact.id, abdmTransactionId: null }, data: { abdmTransactionId: answer.transactionId } })
  }

  // ─── Receiving the data ──────────────────────────────────────────────────────

  // A page pushed by the other facility. The push carries no ABDM credentials, so the one-off secret in the address
  // is what ties it to our request; anything that does not match is refused without saying why.
  async receivePush(token: string, body: unknown): Promise<PushOutcome> {
    const { key } = this.gateway.settings
    if (!key || !token || token.length > 100) return { status: 404 }
    const artefact = await this.prisma.abdmConsentArtefact.findUnique({
      where: { pushTokenHash: pushTokenHash(token) },
      select: {
        id: true, orgId: true, facilityId: true, consentId: true, status: true, hipId: true, careContexts: true, eraseAt: true, dataStatus: true,
        abdmTransactionId: true, keyMaterial: true, request: { select: { patientId: true, branchId: true, eraseAt: true } },
      },
    })
    if (!artefact || artefact.status !== 'granted' || !artefact.keyMaterial || (artefact.dataStatus !== 'requested' && artefact.dataStatus !== 'receiving')) return { status: 404 }

    const page = readPushedPage(body)
    if ('problem' in page) return { status: 400, message: page.problem }
    if (page.transactionId && artefact.abdmTransactionId && page.transactionId !== artefact.abdmTransactionId) return { status: 400, message: 'Transaction id not found' }

    const ours = openJson<OurKeys>(key, artefact.keyMaterial)
    const consented = new Set(artefact.careContexts)
    const eraseAt = artefact.eraseAt ?? artefact.request.eraseAt
    const records: Prisma.AbdmReceivedRecordCreateManyInput[] = []
    let unreadable = 0
    for (const entry of page.entries) {
      // Only what the consent covers is kept, whatever else is sent.
      if (consented.size && !consented.has(entry.careContextReference)) continue
      let plaintext: string
      let bundle: unknown
      try {
        plaintext = decrypt({ privateKey: ours.privateKey, peerPublicKey: page.senderPublicKey, nonce: ours.nonce, peerNonce: page.senderNonce, ciphertext: entry.content })
        bundle = JSON.parse(plaintext)
      } catch (error) {
        if (!(error instanceof FideliusError) && !(error instanceof SyntaxError)) throw error
        unreadable++
        continue
      }
      const summary = summariseBundle(bundle)
      if (!summary) {
        unreadable++
        continue
      }
      records.push({
        orgId: artefact.orgId, artefactId: artefact.id, patientId: artefact.request.patientId, careContextReference: entry.careContextReference,
        hiType: summary.hiType, title: summary.title, recordDate: summary.recordDate, contentHash: contentHash(entry.content),
        content: sealJson(key, bundle), checksumOk: checksumMatches(plaintext, entry.checksum), eraseAt,
      })
    }
    if (unreadable) this.logger.warn({ artefactId: artefact.id, unreadable, page: page.pageNumber }, 'Pushed records could not be read')

    const now = new Date()
    const complete = await this.prisma.transaction(async (tx) => {
      if (records.length) await tx.abdmReceivedRecord.createMany({ data: records, skipDuplicates: true })
      const [state] = await tx.$queryRaw<Array<{ pages_received: number[] }>>`
        update abdm_consent_artefacts
        set pages_received = array(select distinct unnest(pages_received || ${page.pageNumber}::int) order by 1),
            page_count = ${page.pageCount}::int,
            abdm_transaction_id = coalesce(abdm_transaction_id, ${page.transactionId}::varchar),
            data_status = 'receiving',
            updated_at = now()
        where id = ${artefact.id}::uuid and data_status in ('requested', 'receiving')
        returning pages_received`
      if (!state || !pagesComplete(state.pages_received, page.pageCount)) return false
      await this.finishTransfer(tx, artefact.id, now)
      return true
    })
    if (complete) this.logger.log({ artefactId: artefact.id }, 'Records received from another facility')
    return { status: 202 }
  }

  // Every page is in: close the request and tell ABDM what arrived, per care context.
  private async finishTransfer(tx: Prisma.TransactionClient, artefactId: string, now: Date) {
    const artefact = await tx.abdmConsentArtefact.findUniqueOrThrow({
      where: { id: artefactId },
      select: { id: true, orgId: true, facilityId: true, consentId: true, hipId: true, careContexts: true, abdmTransactionId: true, request: { select: { branchId: true } } },
    })
    const received = new Set((await tx.abdmReceivedRecord.findMany({ where: { artefactId }, select: { careContextReference: true }, distinct: ['careContextReference'] })).map((row) => row.careContextReference))
    const references = artefact.careContexts.length ? artefact.careContexts : [...received]
    const statusResponses = references.map((reference) => received.has(reference)
      ? { careContextReference: reference, hiStatus: 'OK', description: 'Received' }
      : { careContextReference: reference, hiStatus: 'ERRORED', description: 'Not received, or could not be decrypted.' })
    const call = await this.transactions.enqueue({
      orgId: artefact.orgId, branchId: artefact.request.branchId, facilityId: artefact.facilityId, operation: 'hiu.data.notify', method: 'POST',
      path: '/api/hiecm/data-flow/v3/health-information/notify', headers: { 'X-HIU-ID': artefact.facilityId }, expectsCallback: false,
      body: {
        notification: {
          consentId: artefact.consentId,
          transactionId: artefact.abdmTransactionId,
          doneAt: now.toISOString(),
          notifier: { type: 'HIU', id: artefact.facilityId },
          statusNotification: { sessionStatus: received.size ? 'TRANSFERRED' : 'FAILED', hipId: artefact.hipId, statusResponses },
        },
      },
    }, tx)
    await tx.abdmConsentArtefact.update({
      where: { id: artefactId },
      data: received.size
        ? { dataStatus: 'received', receivedAt: now, notifyTransactionId: call.id, keyMaterial: null, pushTokenHash: null }
        : { dataStatus: 'failed', notifyTransactionId: call.id, keyMaterial: null, pushTokenHash: null, errorCode: 'NOTHING_READABLE', errorMessage: 'The facility sent records that could not be decrypted or read.' },
    })
  }

  // ─── The sweep ───────────────────────────────────────────────────────────────

  async sweep(now = new Date()) {
    await this.settleUnanswered()
    // Records arrive within minutes when they arrive at all; a request still open after the wait is given up, keeping
    // whatever pages did arrive.
    const stale = await this.prisma.abdmConsentArtefact.findMany({ where: { dataStatus: { in: ['requested', 'receiving'] }, dataRequestedAt: { lt: new Date(now.getTime() - DATA_WAIT_MS) } }, select: { id: true }, take: BATCH })
    for (const { id } of stale) {
      const kept = await this.prisma.abdmReceivedRecord.count({ where: { artefactId: id } })
      await this.prisma.abdmConsentArtefact.update({
        where: { id },
        data: kept
          ? { dataStatus: 'received', receivedAt: now, keyMaterial: null, pushTokenHash: null, errorCode: 'PARTIAL', errorMessage: 'Not every page arrived; what did arrive is kept.' }
          : { dataStatus: 'failed', keyMaterial: null, pushTokenHash: null, errorCode: 'DATA_NOT_RECEIVED', errorMessage: 'The facility did not send the records within an hour.' },
      })
    }
    // The erase date: records go, and the consent is shown as expired.
    const erased = await this.prisma.abdmReceivedRecord.deleteMany({ where: { eraseAt: { lte: now } } })
    const expired = await this.prisma.abdmConsentArtefact.findMany({ where: { status: { in: ['fetching', 'granted'] }, eraseAt: { lte: now } }, select: { requestRowId: true, consentId: true }, take: BATCH })
    for (const artefact of expired) await this.endArtefacts(artefact.requestRowId, [artefact.consentId], 'expired', now)
    await this.prisma.abdmConsentRequest.updateMany({ where: { status: { in: [...OPEN_REQUEST] }, eraseAt: { lte: now } }, data: { status: 'expired', decidedAt: now } })
    return { stale: stale.length, erased: erased.count, expired: expired.length }
  }

  // A call ABDM refused or never answered leaves no callback: carry the outcome onto what waited for it.
  private async settleUnanswered() {
    const [requests, artefacts, dataRequests] = await Promise.all([
      this.prisma.abdmConsentRequest.findMany({ where: { status: 'requested', transactionId: { not: null } }, select: { id: true, transactionId: true }, take: BATCH }),
      this.prisma.abdmConsentArtefact.findMany({ where: { status: 'fetching', fetchTransactionId: { not: null } }, select: { id: true, fetchTransactionId: true }, take: BATCH }),
      this.prisma.abdmConsentArtefact.findMany({ where: { dataStatus: 'requested', dataTransactionId: { not: null } }, select: { id: true, dataTransactionId: true }, take: BATCH }),
    ])
    const ids = [...requests.map((row) => row.transactionId!), ...artefacts.map((row) => row.fetchTransactionId!), ...dataRequests.map((row) => row.dataTransactionId!)]
    if (!ids.length) return
    const ended = await this.prisma.abdmTransaction.findMany({ where: { id: { in: ids }, status: { in: [...SETTLED_UNANSWERED] } }, select: { id: true, errorCode: true, errorMessage: true } })
    for (const call of ended) {
      const error = { errorCode: clip(call.errorCode ?? 'NO_ANSWER', 60), errorMessage: clip(call.errorMessage ?? 'ABDM did not answer this call.', 500) }
      await this.prisma.abdmConsentRequest.updateMany({ where: { transactionId: call.id, status: 'requested' }, data: { status: 'failed', ...error } })
      await this.prisma.abdmConsentArtefact.updateMany({ where: { fetchTransactionId: call.id, status: 'fetching' }, data: { status: 'failed', ...error } })
      await this.prisma.abdmConsentArtefact.updateMany({ where: { dataTransactionId: call.id, dataStatus: 'requested' }, data: { dataStatus: 'failed', keyMaterial: null, pushTokenHash: null, ...error } })
    }
  }

  // ─── For people ──────────────────────────────────────────────────────────────

  // A patient's record requests, what was granted, and the records held. Never the record contents.
  async forPatient(access: AccessContext, patientId: string) {
    await this.visiblePatient(access, patientId)
    const now = new Date()
    const [requests, records] = await Promise.all([
      this.prisma.abdmConsentRequest.findMany({ where: { orgId: access.orgId, patientId }, orderBy: { createdAt: 'desc' }, take: 50, select: REQUEST_SELECT }),
      this.prisma.abdmReceivedRecord.findMany({
        where: { orgId: access.orgId, patientId, eraseAt: { gt: now } },
        orderBy: [{ recordDate: 'desc' }, { receivedAt: 'desc' }],
        take: 500,
        select: RECORD_SELECT,
      }),
    ])
    return { requests, records: records.map(recordView) }
  }

  // One received document, opened. Every opening is audited.
  async readRecord(access: AccessContext, userId: string, id: string, client: ClientInfo) {
    const row = await this.prisma.abdmReceivedRecord.findFirst({ where: { id, orgId: access.orgId, eraseAt: { gt: new Date() } }, select: { ...RECORD_SELECT, patientId: true, content: true } })
    if (!row) throw notFound('Record not found.')
    await this.visiblePatient(access, row.patientId)
    await this.audit.record({ action: 'abdm.record.viewed', entityType: 'patient', entityId: row.patientId, orgId: access.orgId, actorUserId: userId, details: { recordId: row.id, hiType: row.hiType } }, client)
    return { ...recordView(row), bundle: openJson(this.key, row.content) }
  }

  private async requestView(orgId: string, id: string) {
    return this.prisma.abdmConsentRequest.findFirstOrThrow({ where: { id, orgId }, select: REQUEST_SELECT })
  }

  private async ownRequest(access: AccessContext, id: string) {
    const row = await this.prisma.abdmConsentRequest.findFirst({ where: { id, orgId: access.orgId }, select: { id: true, orgId: true, branchId: true, facilityId: true, patientId: true, status: true, consentRequestId: true } })
    if (!row) throw notFound('Request not found.')
    await this.visiblePatient(access, row.patientId)
    return row
  }

  // The same rule the chart uses: a therapist sees only the patients booked with them.
  private async visiblePatient(access: AccessContext, patientId: string) {
    const scope = await this.careScope.resolve(access)
    const where: Prisma.PatientWhereInput = { id: patientId, orgId: access.orgId, ...(scope.patients === 'all' ? {} : { appointments: { some: { practitionerId: scope.patients.practitionerId } } }) }
    if (!(await this.prisma.patient.findFirst({ where, select: { id: true } }))) throw notFound('Patient not found.')
  }
}

const REQUEST_SELECT = {
  id: true, branchId: true, facilityId: true, abhaAddress: true, requesterName: true, purposeCode: true, hiTypes: true, dateFrom: true, dateTo: true, eraseAt: true,
  status: true, errorCode: true, errorMessage: true, decidedAt: true, createdAt: true,
  requestedBy: { select: { id: true, fullName: true } },
  artefacts: {
    orderBy: { createdAt: 'asc' as const },
    select: {
      id: true, status: true, hipId: true, hipName: true, hiTypes: true, dateFrom: true, dateTo: true, eraseAt: true, dataStatus: true, dataRequestedAt: true, receivedAt: true,
      errorCode: true, errorMessage: true, endedAt: true, _count: { select: { records: true } },
    },
  },
} satisfies Prisma.AbdmConsentRequestSelect

const RECORD_SELECT = {
  id: true, careContextReference: true, hiType: true, title: true, recordDate: true, checksumOk: true, receivedAt: true, eraseAt: true,
  artefact: { select: { id: true, hipId: true, hipName: true } },
} satisfies Prisma.AbdmReceivedRecordSelect

const recordView = (row: Prisma.AbdmReceivedRecordGetPayload<{ select: typeof RECORD_SELECT }>) => ({
  id: row.id, careContextReference: row.careContextReference, hiType: row.hiType, title: row.title, recordDate: row.recordDate, checksumOk: row.checksumOk,
  receivedAt: row.receivedAt, eraseAt: row.eraseAt, artefactId: row.artefact.id, hipId: row.artefact.hipId, hipName: row.artefact.hipName,
})
