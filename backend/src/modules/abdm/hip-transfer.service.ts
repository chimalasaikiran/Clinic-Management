import { createHash } from 'node:crypto'
import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'
import { PrismaService } from '../../database/prisma.service'
import { AbdmError, clip } from './abdm.logic'
import { AbdmCallbackHandlers, ReceivedCallback } from './callback-handlers'
import { AbdmCareContextsService } from './care-contexts.service'
import {
  CONSENT_EXPIRED, CONSENT_NOT_GRANTED, CONSENT_UNKNOWN, KeyMaterial, abdmDate, pages, pushUrlProblem, rangeInside, readConsentNotice, readHiRequest,
} from './consent.logic'
import { buildBundle, HiType } from './fhir'
import { encrypt, generateKeys } from './fidelius'
import { AbdmGateway } from './gateway.client'
import { openJson, sealJson } from './sealed'
import { AbdmTransactionsService } from './transactions.service'

export const CONSENT_NOTIFY_PATH = '/api/v3/consent/request/hip/notify'
export const HI_REQUEST_PATH = '/api/v3/hip/health-information/request'

const SWEEP_MS = 5_000
const BATCH = 5
// A push that failed is tried again after 1 and 4 minutes; the third failure ends the transfer.
const MAX_ATTEMPTS = 3
// A transfer left "sending" this long belonged to a process that stopped mid-push.
const STUCK_MS = 10 * 60_000

interface Refusal {
  code: string
  message: string
}

interface Entry {
  content: string
  media: 'application/fhir+json'
  checksum: string
  careContextReference: string
}

// Sharing records under consent (M2, HIP_INIT_SHARE_CARECONTEXT). The patient approves a request in their PHR app;
// ABDM sends the consent here, then a request for the data with the requester's public key and push URL. The clinic
// checks the request against the stored consent, builds a FHIR document per visit and record type, encrypts each for
// the requester's key, pushes them in pages, tells ABDM how it went, and records every disclosure.
//
// What may be sent is narrowed four times: the consent's care contexts, which must be visits linked to the consent's
// ABHA address at this facility; the consent's record types; the requested dates, which must lie inside the
// consented ones; and the patient app's release rules, which the care-context service applies to what it reads.
@Injectable()
export class AbdmHipTransferService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('AbdmHipTransfer')
  private timer: NodeJS.Timeout | null = null
  private running = false

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
    private readonly transactions: AbdmTransactionsService,
    private readonly careContexts: AbdmCareContextsService,
    private readonly handlers: AbdmCallbackHandlers,
  ) {}

  onModuleInit() {
    this.handlers.register(CONSENT_NOTIFY_PATH, (callback) => this.onConsent(callback))
    this.handlers.register(HI_REQUEST_PATH, (callback) => this.onRequest(callback))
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
      await this.runOnce()
    } catch (error) {
      this.logger.error({ err: error }, 'ABDM transfer run failed')
    } finally {
      this.running = false
    }
  }

  private get key() {
    return this.gateway.settings.key!
  }

  private answer(callback: ReceivedCallback, operation: string, path: string, body: Record<string, unknown>) {
    return this.transactions.enqueue({
      orgId: callback.orgId, branchId: callback.branchId, facilityId: callback.facilityId,
      operation, method: 'POST', path, expectsCallback: false,
      body: { ...body, response: { requestId: callback.requestId } },
    })
  }

  // ─── The consent ────────────────────────────────────────────────────────────

  async onConsent(callback: ReceivedCallback) {
    const notice = readConsentNotice(callback.body)
    const path = '/api/hiecm/consent/v3/request/hip/on-notify'
    const now = new Date()

    if (notice.kind === 'malformed') {
      this.logger.warn({ callbackId: callback.id, reason: notice.reason }, 'Consent notification could not be read')
      if (notice.consentId) await this.answer(callback, 'hip.consent.on-notify', path, { acknowledgement: { status: 'UNKNOWN', consentId: notice.consentId }, error: { code: 'CONSENT_MALFORMED', message: 'The consent could not be read.' } })
      return
    }

    if (notice.kind === 'ended') {
      await this.prisma.abdmConsent.updateMany({
        where: { facilityId: callback.facilityId, consentId: notice.consentId, orgId: callback.orgId, status: 'granted' },
        data: { status: notice.status, endedAt: now },
      })
      // Requests not yet served under it are stopped; the worker re-checks the consent before every push as well.
      await this.answer(callback, 'hip.consent.on-notify', path, { acknowledgement: { status: 'OK', consentId: notice.consentId } })
      return
    }

    const { consent, signature } = notice
    if (consent.hipId && consent.hipId !== callback.facilityId) {
      this.logger.warn({ callbackId: callback.id, facilityId: callback.facilityId }, 'Consent names another HIP')
      await this.answer(callback, 'hip.consent.on-notify', path, { acknowledgement: { status: 'UNKNOWN', consentId: consent.consentId }, error: { code: 'HIP_MISMATCH', message: 'This consent is for another facility.' } })
      return
    }
    const patientId = await this.patientFor(callback, consent.abhaAddress, consent.careContexts.map((c) => c.careContextReference))
    const data = {
      status: 'granted' as const, abhaAddress: consent.abhaAddress, patientId,
      hiTypes: consent.hiTypes, careContexts: consent.careContexts.map((c) => c.careContextReference),
      dateFrom: consent.dateFrom, dateTo: consent.dateTo, eraseAt: consent.eraseAt,
      purposeCode: consent.purposeCode, purposeText: consent.purposeText, hiuId: consent.hiuId, hiuName: consent.hiuName, requesterName: consent.requesterName,
      detail: sealJson(this.key, consent.detail), signature, endedAt: null,
    }
    await this.prisma.abdmConsent.upsert({
      where: { facilityId_consentId: { facilityId: callback.facilityId, consentId: consent.consentId } },
      create: { ...data, orgId: callback.orgId, branchId: callback.branchId, facilityId: callback.facilityId, consentId: consent.consentId },
      update: data,
    })
    await this.answer(callback, 'hip.consent.on-notify', path, { acknowledgement: { status: 'OK', consentId: consent.consentId } })
  }

  // The patient whose linked visits the consent names. Null when none of them is linked to this address here.
  private async patientFor(callback: ReceivedCallback, abhaAddress: string, references: string[]) {
    const link = await this.prisma.abdmCareContextLink.findFirst({
      where: { orgId: callback.orgId, facilityId: callback.facilityId, status: 'linked', abhaAddress: { equals: abhaAddress, mode: 'insensitive' }, encounter: { reference: { in: references } } },
      select: { patientId: true },
    })
    return link?.patientId ?? null
  }

  // ─── The request for data ───────────────────────────────────────────────────

  async onRequest(callback: ReceivedCallback) {
    const read = readHiRequest(callback.body)
    const path = '/api/hiecm/data-flow/v3/health-information/hip/on-request'
    if (!('request' in read)) {
      if (!read.transactionId) throw new AbdmError('rejected', 'HI_REQUEST_MALFORMED', 'The data request had no transaction id, so it cannot be answered.')
      await this.answer(callback, 'hip.data.on-request', path, { hiRequest: { transactionId: read.transactionId, sessionStatus: 'ERRORED' }, error: { code: 'HI_REQUEST_MALFORMED', message: read.reason } })
      return
    }
    const { request } = read
    const refuse = (refusal: Refusal) => this.answer(callback, 'hip.data.on-request', path, { hiRequest: { transactionId: request.transactionId, sessionStatus: 'ERRORED' }, error: refusal })

    if (await this.prisma.abdmDataTransfer.findUnique({ where: { facilityId_abdmTransactionId: { facilityId: callback.facilityId, abdmTransactionId: request.transactionId } }, select: { id: true } })) return

    const consent = await this.prisma.abdmConsent.findUnique({
      where: { facilityId_consentId: { facilityId: callback.facilityId, consentId: request.consentId } },
      select: { id: true, orgId: true, status: true, dateFrom: true, dateTo: true, eraseAt: true },
    })
    const now = new Date()
    if (!consent || consent.orgId !== callback.orgId) return void (await refuse(CONSENT_UNKNOWN))
    if (consent.status === 'expired' || consent.eraseAt.getTime() <= now.getTime()) {
      await this.prisma.abdmConsent.updateMany({ where: { id: consent.id, status: 'granted' }, data: { status: 'expired', endedAt: now } })
      return void (await refuse(CONSENT_EXPIRED))
    }
    if (consent.status !== 'granted') return void (await refuse(CONSENT_NOT_GRANTED))
    if (!rangeInside({ from: request.dateFrom, to: request.dateTo }, { from: consent.dateFrom, to: consent.dateTo })) {
      return void (await refuse({ code: 'DATE_RANGE_OUTSIDE_CONSENT', message: 'The requested dates are outside the consented dates.' }))
    }
    const keyExpiry = abdmDate(request.keyMaterial.dhPublicKey.expiry)
    if (keyExpiry && keyExpiry.getTime() <= now.getTime()) return void (await refuse({ code: 'KEY_EXPIRED', message: 'The key material has expired.' }))
    const problem = pushUrlProblem(request.dataPushUrl)
    if (problem) {
      this.logger.warn({ callbackId: callback.id, problem }, 'Data push URL refused')
      return void (await refuse({ code: 'DATA_PUSH_URL_INVALID', message: 'The data push URL cannot be used.' }))
    }

    await this.prisma.transaction(async (tx) => {
      await tx.abdmDataTransfer.create({
        data: {
          orgId: callback.orgId, branchId: callback.branchId, facilityId: callback.facilityId, consentRowId: consent.id,
          abdmTransactionId: request.transactionId, status: 'acknowledged', dateFrom: request.dateFrom, dateTo: request.dateTo,
          dataPushUrl: request.dataPushUrl, keyMaterial: sealJson(this.key, request.keyMaterial),
        },
      })
      await this.transactions.enqueue({
        orgId: callback.orgId, branchId: callback.branchId, facilityId: callback.facilityId, operation: 'hip.data.on-request', method: 'POST', path, expectsCallback: false,
        body: { hiRequest: { transactionId: request.transactionId, sessionStatus: 'ACKNOWLEDGED' }, response: { requestId: callback.requestId } },
      }, tx)
    })
  }

  // ─── Building, encrypting and pushing ───────────────────────────────────────

  async runOnce(now = new Date()) {
    await this.prisma.abdmConsent.updateMany({ where: { status: 'granted', eraseAt: { lte: now } }, data: { status: 'expired', endedAt: now } })
    await this.prisma.abdmDataTransfer.updateMany({
      where: { status: 'sending', updatedAt: { lt: new Date(now.getTime() - STUCK_MS) } },
      data: { status: 'acknowledged', nextAttemptAt: now },
    })
    const due = await this.prisma.abdmDataTransfer.findMany({ where: { status: 'acknowledged', nextAttemptAt: { lte: now } }, orderBy: { nextAttemptAt: 'asc' }, take: BATCH, select: { id: true } })
    let done = 0
    for (const { id } of due) {
      // Claimed by one worker only.
      const { count } = await this.prisma.abdmDataTransfer.updateMany({ where: { id, status: 'acknowledged' }, data: { status: 'sending', attempts: { increment: 1 } } })
      if (!count) continue
      try {
        await this.transfer(id, now)
      } catch (error) {
        this.logger.error({ err: error, transferId: id }, 'ABDM transfer failed unexpectedly')
        await this.finish(id, { ok: false, code: 'TRANSFER_FAILED', message: 'Clinic OS could not prepare the records.' }, [], now)
      }
      done++
    }
    return done
  }

  private async transfer(id: string, now: Date) {
    const row = await this.prisma.abdmDataTransfer.findUniqueOrThrow({
      where: { id },
      select: {
        id: true, orgId: true, facilityId: true, abdmTransactionId: true, dateFrom: true, dateTo: true, dataPushUrl: true, keyMaterial: true, attempts: true,
        consent: { select: { id: true, status: true, eraseAt: true, abhaAddress: true, hiTypes: true, careContexts: true } },
      },
    })
    const consent = row.consent
    if (consent.status !== 'granted' || consent.eraseAt.getTime() <= now.getTime()) {
      return this.finish(id, { ok: false, ...(consent.status === 'granted' || consent.status === 'expired' ? CONSENT_EXPIRED : CONSENT_NOT_GRANTED) }, [], now)
    }

    // The consented visits that are linked to the consent's address at this facility and fall in the requested dates.
    const links = await this.prisma.abdmCareContextLink.findMany({
      where: {
        orgId: row.orgId, facilityId: row.facilityId, status: 'linked', abhaAddress: { equals: consent.abhaAddress, mode: 'insensitive' },
        encounter: { reference: { in: consent.careContexts }, signedAt: { gte: row.dateFrom, lte: row.dateTo } },
      },
      select: { encounterId: true, patientId: true },
    })
    const types = new Set(consent.hiTypes)
    const requester = openJson<KeyMaterial>(this.key, row.keyMaterial)
    const ours = generateKeys()
    const entries: Entry[] = []
    const sent: Array<{ encounterId: string; patientId: string; reference: string; hiType: HiType }> = []
    for (const link of links) {
      const record = await this.careContexts.record(row.orgId, link.encounterId)
      const [context] = await this.careContexts.forEncounters(row.orgId, [link.encounterId])
      if (!record || !context) continue
      for (const hiType of context.hiTypes.filter((type) => types.has(type))) {
        const plaintext = JSON.stringify(buildBundle(hiType, record, now))
        entries.push({
          content: encrypt({ privateKey: ours.privateKey, peerPublicKey: requester.dhPublicKey.keyValue, nonce: ours.nonce, peerNonce: requester.nonce, plaintext }),
          media: 'application/fhir+json',
          // MD5 of the document before encryption. NHA's reference integration sends a placeholder; confirm in the sandbox.
          checksum: createHash('md5').update(plaintext).digest('hex'),
          careContextReference: context.reference,
        })
        sent.push({ encounterId: link.encounterId, patientId: link.patientId, reference: context.reference, hiType })
      }
    }

    if (!entries.length) return this.finish(id, { ok: false, code: 'NO_RECORDS', message: 'No records matched the consent and the requested dates.' }, [], now)

    const keyMaterial = {
      cryptoAlg: 'ECDH',
      curve: 'Curve25519',
      // Expiry and parameters are copied from the requester's key material, as NHA's reference integration does.
      dhPublicKey: { expiry: requester.dhPublicKey.expiry, parameters: requester.dhPublicKey.parameters ?? 'Curve25519/32byte random key', keyValue: ours.publicKey },
      nonce: ours.nonce,
    }
    const chunks = pages(entries)
    try {
      for (const [index, chunk] of chunks.entries()) {
        await this.gateway.push(row.dataPushUrl, { pageNumber: index + 1, pageCount: chunks.length, transactionId: row.abdmTransactionId, entries: chunk, keyMaterial })
      }
    } catch (error) {
      if (!(error instanceof AbdmError)) throw error
      this.logger.warn({ transferId: id, code: error.code, attempt: row.attempts }, 'Data push did not go through')
      if (row.attempts < MAX_ATTEMPTS && error.kind !== 'rejected') {
        await this.prisma.abdmDataTransfer.update({ where: { id }, data: { status: 'acknowledged', nextAttemptAt: new Date(now.getTime() + row.attempts * row.attempts * 60_000), errorCode: error.code, errorMessage: clip(error.message, 500) } })
        return
      }
      return this.finish(id, { ok: false, code: error.code, message: error.message }, [], now)
    }
    await this.prisma.abdmDataTransfer.update({ where: { id }, data: { pageCount: chunks.length, entryCount: entries.length } })
    return this.finish(id, { ok: true }, sent, now)
  }

  // Records the outcome, the disclosures, and the notice to ABDM, in one transaction.
  private async finish(id: string, outcome: { ok: true } | { ok: false; code: string; message: string }, sent: Array<{ encounterId: string; patientId: string; reference: string; hiType: HiType }>, now: Date) {
    const row = await this.prisma.abdmDataTransfer.findUniqueOrThrow({
      where: { id },
      select: { id: true, orgId: true, branchId: true, facilityId: true, abdmTransactionId: true, consent: { select: { id: true, consentId: true, careContexts: true, hiuId: true, hiuName: true, purposeCode: true } } },
    })
    const delivered = new Set(sent.map((entry) => entry.reference))
    const statusResponses = row.consent.careContexts.map((reference) => delivered.has(reference)
      ? { careContextReference: reference, hiStatus: 'DELIVERED', description: 'Delivered' }
      : { careContextReference: reference, hiStatus: 'ERRORED', description: outcome.ok ? 'No records for this care context in the requested dates.' : clip(outcome.message, 200) })
    await this.prisma.transaction(async (tx) => {
      const call = await this.transactions.enqueue({
        orgId: row.orgId, branchId: row.branchId, facilityId: row.facilityId, operation: 'hip.data.notify', method: 'POST', path: '/api/hiecm/data-flow/v3/health-information/notify', expectsCallback: false,
        body: {
          notification: {
            consentId: row.consent.consentId,
            transactionId: row.abdmTransactionId,
            doneAt: now.toISOString(),
            notifier: { type: 'HIP', id: row.facilityId },
            statusNotification: { sessionStatus: outcome.ok ? 'TRANSFERRED' : 'FAILED', hipId: row.facilityId, statusResponses },
          },
        },
      }, tx)
      await tx.abdmDataTransfer.update({
        where: { id },
        data: outcome.ok
          ? { status: 'transferred', transferredAt: now, notifyTransactionId: call.id, errorCode: null, errorMessage: null }
          : { status: 'failed', notifyTransactionId: call.id, errorCode: clip(outcome.code, 60), errorMessage: clip(outcome.message, 500) },
      })
      if (sent.length) {
        await tx.abdmDisclosure.createMany({
          data: sent.map((entry) => ({
            orgId: row.orgId, transferId: row.id, consentRowId: row.consent.id, patientId: entry.patientId, encounterId: entry.encounterId, hiType: entry.hiType,
            status: 'delivered' as const, hiuId: row.consent.hiuId, hiuName: row.consent.hiuName, purposeCode: row.consent.purposeCode,
          })),
        })
      }
    })
  }

  // ─── For people ─────────────────────────────────────────────────────────────

  // A patient's consents and what was sent under them. Never the consent artefact's body or any record content.
  async patientSharing(orgId: string, patientId: string) {
    const [consents, disclosures] = await Promise.all([
      this.prisma.abdmConsent.findMany({
        where: { orgId, patientId },
        orderBy: { grantedAt: 'desc' },
        select: { id: true, consentId: true, facilityId: true, status: true, hiTypes: true, careContexts: true, dateFrom: true, dateTo: true, eraseAt: true, purposeCode: true, purposeText: true, hiuName: true, requesterName: true, grantedAt: true, endedAt: true },
      }),
      this.prisma.abdmDisclosure.findMany({
        where: { orgId, patientId },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: { id: true, hiType: true, status: true, hiuName: true, purposeCode: true, createdAt: true, encounter: { select: { id: true, reference: true, type: true, signedAt: true } }, consent: { select: { consentId: true } } },
      }),
    ])
    return { consents, disclosures }
  }
}
