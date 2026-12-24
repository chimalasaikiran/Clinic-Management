import { Injectable, Logger } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { conflict, notFound } from '../../common/errors/app-error'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { Db, PrismaService } from '../../database/prisma.service'
import { isUniqueViolation } from '../../database/prisma-errors'
import { retryAt } from '../abdm/abdm.logic'
import { AbdmGateway } from '../abdm/gateway.client'
import { openJson, sealJson } from '../abdm/sealed'
import { NhcxClient } from './nhcx.client'
import {
  clip,
  IncomingAction,
  isIncomingAction,
  jweDecrypt,
  jweEncrypt,
  jweHeader,
  NhcxError,
  OutgoingAction,
  ProtocolHeader,
  protocolHeader,
  ProtocolStatus,
  readProtocolHeader,
  receiptBody,
} from './nhcx.logic'
import { NhcxParticipantsService } from './participants.service'

// What is kept (encrypted) for each message: the protocol header and the decrypted payload, usually a FHIR bundle.
export interface StoredMessage {
  header: ProtocolHeader
  payload: unknown
}

export interface OutgoingMessage {
  orgId: string
  branchId: string
  action: OutgoingAction
  recipientCode: string
  status: ProtocolStatus
  // Set for an answer (the request's correlation id) and for a status check (the api_call_id it asks about).
  correlationId?: string
  workflowId?: string | null
  abhaNumber?: string | null
  claimId?: string | null
  policyId?: string | null
  // A FHIR bundle, or '' for a status check, which has no payload.
  payload: unknown
  createdById: string | null
}

export interface ReceivedMessage {
  id: string
  orgId: string
  branchId: string
  action: IncomingAction
  header: ProtocolHeader
  payload: unknown
  // The message of ours this one answers, when it answers one.
  answers: { id: string; action: string; claimId: string | null; policyId: string | null } | null
}

export type MessageHandler = (message: ReceivedMessage) => Promise<void>

// One of our messages that will not reach the insurer: the exchange refused it, or NHCX reported an error for it.
export interface FailedMessage {
  id: string
  action: string
  claimId: string | null
  policyId: string | null
  errorCode: string | null
  errorMessage: string | null
}
export type FailureHandler = (message: FailedMessage) => Promise<void>

// Answers to our requests: each must belong to a thread we started with the same participant.
const RESPONSES: Partial<Record<IncomingAction, OutgoingAction>> = {
  'coverageeligibility/on_check': 'coverageeligibility/check',
  'preauth/on_submit': 'preauth/submit',
  'claim/on_submit': 'claim/submit',
}

export interface ReceiveOutcome {
  status: 202 | 400 | 404
  body: ReturnType<typeof receiptBody>
}

const LIST_SELECT = {
  id: true, branchId: true, direction: true, action: true, senderCode: true, recipientCode: true, apiCallId: true, correlationId: true,
  workflowId: true, protocolStatus: true, status: true, claimId: true, policyId: true, httpStatus: true, errorCode: true, errorMessage: true,
  attempts: true, acceptedAt: true, processedAt: true, createdAt: true,
} as const

// The NHCX message log. Outgoing messages are queued here and sent by the worker; incoming ones are decrypted, kept,
// receipted at once (NHCX allows 30 seconds) and acted on by the worker through the handlers features register.
@Injectable()
export class NhcxMessagesService {
  private readonly logger = new Logger('NhcxMessages')
  private readonly handlers = new Map<IncomingAction, MessageHandler>()
  private readonly failureHandlers = new Map<OutgoingAction, FailureHandler>()

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
    private readonly client: NhcxClient,
    private readonly participants: NhcxParticipantsService,
    private readonly audit: AuditService,
  ) {
    this.register('error', (message) => this.onProtocolAnswer(message))
    this.register('on_status', (message) => this.onProtocolAnswer(message))
  }

  register(action: IncomingAction, handler: MessageHandler) {
    if (this.handlers.has(action)) throw new Error(`An NHCX handler is already registered for ${action}`)
    this.handlers.set(action, handler)
  }

  // What a feature does when one of its messages fails, so a step waiting on the insurer can be sent again.
  onFailure(action: OutgoingAction, handler: FailureHandler) {
    if (this.failureHandlers.has(action)) throw new Error(`An NHCX failure handler is already registered for ${action}`)
    this.failureHandlers.set(action, handler)
  }

  private async failed(id: string) {
    const row = await this.prisma.nhcxMessage.findUnique({ where: { id }, select: { id: true, action: true, claimId: true, policyId: true, errorCode: true, errorMessage: true, status: true } })
    const handler = row?.status === 'failed' ? this.failureHandlers.get(row.action as OutgoingAction) : undefined
    if (!row || !handler) return
    try {
      await handler(row)
    } catch (error) {
      this.logger.error({ err: error, messageId: id }, 'NHCX failure handler failed')
    }
  }

  private secret() {
    const key = this.gateway.settings.key
    if (!key) throw new NhcxError('rejected', 'ABDM_NOT_CONFIGURED', 'ABDM_SECRET_KEY is not set on this server.')
    return key
  }

  // ─── Sending ────────────────────────────────────────────────────────────────

  // Queues one message; the header (and its api_call_id) is fixed now, so the message can be followed at once.
  async enqueue(message: OutgoingMessage, db: Db = this.prisma) {
    const sender = await this.participants.sender(message.orgId, message.branchId)
    const header = protocolHeader({
      sender,
      recipient: message.recipientCode,
      status: message.status,
      correlationId: message.correlationId,
      workflowId: message.workflowId,
      abhaNumber: message.abhaNumber,
    })
    const stored: StoredMessage = { header, payload: message.payload }
    return db.nhcxMessage.create({
      data: {
        orgId: message.orgId,
        branchId: message.branchId,
        direction: 'outgoing',
        action: message.action,
        senderCode: sender,
        recipientCode: message.recipientCode,
        apiCallId: header['x-hcx-api_call_id'],
        correlationId: header['x-hcx-correlation_id'],
        workflowId: message.workflowId ?? null,
        protocolStatus: message.status,
        status: 'queued',
        claimId: message.claimId ?? null,
        policyId: message.policyId ?? null,
        payload: sealJson(this.secret(), stored),
        createdById: message.createdById,
      },
      select: LIST_SELECT,
    })
  }

  // Sends one claimed message: encrypted for the recipient's registered certificate at the moment of sending.
  async deliver(id: string) {
    const row = await this.prisma.nhcxMessage.findUniqueOrThrow({ where: { id }, select: { id: true, action: true, recipientCode: true, payload: true, attempts: true } })
    const now = new Date()
    let data
    if (!row.payload) {
      data = { status: 'failed' as const, errorCode: 'NHCX_BODY_EXPIRED', errorMessage: 'The message was no longer held, so it could not be sent.' }
    } else {
      try {
        const { header, payload } = openJson<StoredMessage>(this.secret(), row.payload)
        const key = await this.client.recipientKey(row.recipientCode)
        const plaintext = typeof payload === 'string' ? payload : JSON.stringify(payload)
        const { status, receipt } = await this.client.send(row.action, jweEncrypt(header, plaintext, key))
        const refused = readReceiptError(receipt)
        data = refused
          ? { status: 'failed' as const, httpStatus: status, errorCode: refused.code, errorMessage: refused.message }
          : { status: 'accepted' as const, acceptedAt: now, httpStatus: status, errorCode: null, errorMessage: null }
      } catch (error) {
        if (!(error instanceof NhcxError)) throw error
        const failed = { status: 'failed' as const, httpStatus: error.httpStatus, errorCode: error.code, errorMessage: clip(error.message) }
        if (error.kind === 'retryable') {
          const retry = retryAt(row.attempts, now)
          data = retry ? { status: 'queued' as const, nextAttemptAt: retry, httpStatus: error.httpStatus, errorCode: error.code, errorMessage: clip(error.message) } : failed
        } else if (error.kind === 'unknown') {
          data = { status: 'unknown' as const, httpStatus: error.httpStatus, errorCode: error.code, errorMessage: clip(error.message) }
        } else {
          // A refusal may come from a certificate the recipient has since replaced: look it up afresh next time.
          this.client.forgetKey(row.recipientCode)
          data = failed
        }
        this.logger.warn({ messageId: row.id, action: row.action, code: error.code, kind: error.kind }, 'NHCX message did not go through')
      }
    }
    const { count } = await this.prisma.nhcxMessage.updateMany({ where: { id, status: 'sending' }, data })
    if (count && data.status === 'failed') await this.failed(id)
  }

  // ─── Receiving ──────────────────────────────────────────────────────────────

  // A message NHCX delivers to <endpoint>/v1/<action>. It is answered within the request: stored and receipted, or
  // refused with the reason. What it means for a claim is worked out afterwards by the worker.
  async receive(action: string, body: unknown): Promise<ReceiveOutcome> {
    const refuse = (status: 400 | 404, code: string, message: string, header: ProtocolHeader | null = null): ReceiveOutcome => ({ status, body: receiptBody(header, action, { code, message }) })
    if (!isIncomingAction(action)) return refuse(404, 'ERR_INVALID_ACTION', 'Clinic OS does not receive this NHCX action.')
    const compact = (body as { payload?: unknown } | null)?.payload
    // Protocol errors and status answers may arrive as a plain header object rather than encrypted.
    const plainHeader = action === 'error' || action === 'on_status' ? plainProtocolHeader(body) : null
    const rawHeader = typeof compact === 'string' ? jweHeader(compact) : plainHeader
    if (!rawHeader) return refuse(400, 'ERR_INVALID_PAYLOAD', 'The body must be {"payload": "<compact JWE>"}.')
    const read = readProtocolHeader(rawHeader)
    if (!read.ok) return refuse(400, 'ERR_MANDATORY_HEADER_MISSING', `The protocol header ${read.field} is missing or invalid.`)
    const header = read.header
    const recipient = await this.participants.recipient(header['x-hcx-recipient_code'])
    if (!recipient) return refuse(404, 'ERR_INVALID_RECIPIENT', 'No participant here has this code.', header)

    let payload: unknown = null
    if (typeof compact === 'string') {
      try {
        const opened = jweDecrypt(compact, recipient.key)
        payload = parsePayload(opened.plaintext)
      } catch (error) {
        if (!(error instanceof NhcxError)) throw error
        return refuse(400, 'ERR_INVALID_ENCRYPTION', error.message, header)
      }
    }

    // An answer must belong to a thread we started with that participant; anything else is not acted on.
    const answers = await this.prisma.nhcxMessage.findFirst({
      where: {
        orgId: recipient.orgId,
        direction: 'outgoing',
        ...(action === 'on_status' || action === 'error'
          ? { OR: [{ apiCallId: header['x-hcx-correlation_id'] }, { correlationId: header['x-hcx-correlation_id'] }] }
          : { correlationId: header['x-hcx-correlation_id'] }),
        ...(RESPONSES[action] ? { action: RESPONSES[action], recipientCode: header['x-hcx-sender_code'] } : {}),
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, claimId: true, policyId: true },
    })
    if (RESPONSES[action] && !answers) return refuse(400, 'ERR_INVALID_CORRELATION_ID', 'No request of ours has this correlation id.', header)

    try {
      await this.prisma.nhcxMessage.create({
        data: {
          orgId: recipient.orgId,
          branchId: recipient.branchId,
          direction: 'incoming',
          action,
          senderCode: header['x-hcx-sender_code'],
          recipientCode: header['x-hcx-recipient_code'],
          apiCallId: header['x-hcx-api_call_id'],
          correlationId: header['x-hcx-correlation_id'],
          workflowId: typeof header['x-hcx-workflow_id'] === 'string' ? clip(header['x-hcx-workflow_id'], 40) : null,
          protocolStatus: clip(header['x-hcx-status'], 30),
          status: 'received',
          claimId: answers?.claimId ?? null,
          policyId: answers?.policyId ?? null,
          payload: sealJson(this.secret(), { header, payload } satisfies StoredMessage),
        },
      })
    } catch (error) {
      // NHCX retries a delivery it thinks failed: the same api_call_id is receipted again, and kept once.
      if (!isUniqueViolation(error)) throw error
    }
    return { status: 202, body: receiptBody(header, action, null) }
  }

  // Acts on one claimed incoming message.
  async process(id: string) {
    const row = await this.prisma.nhcxMessage.findUniqueOrThrow({
      where: { id },
      select: { id: true, orgId: true, branchId: true, action: true, correlationId: true, senderCode: true, payload: true },
    })
    const now = new Date()
    const handler = isIncomingAction(row.action) ? this.handlers.get(row.action) : undefined
    if (!handler || !row.payload) {
      await this.prisma.nhcxMessage.update({ where: { id }, data: { status: 'unhandled', processedAt: now, claimedAt: null } })
      return
    }
    const action = row.action as IncomingAction
    try {
      const stored = openJson<StoredMessage>(this.secret(), row.payload)
      const answers = await this.prisma.nhcxMessage.findFirst({
        where: {
          orgId: row.orgId,
          direction: 'outgoing',
          ...(action === 'on_status' || action === 'error' ? { OR: [{ apiCallId: row.correlationId }, { correlationId: row.correlationId }] } : { correlationId: row.correlationId }),
          ...(RESPONSES[action] ? { action: RESPONSES[action], recipientCode: row.senderCode } : {}),
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true, action: true, claimId: true, policyId: true },
      })
      await handler({ id: row.id, orgId: row.orgId, branchId: row.branchId, action, header: stored.header, payload: stored.payload, answers })
      await this.prisma.nhcxMessage.update({ where: { id }, data: { status: 'processed', processedAt: now, claimedAt: null, errorCode: null, errorMessage: null } })
    } catch (error) {
      this.logger.error({ err: error, messageId: id, action: row.action }, 'NHCX message handler failed')
      const code = error instanceof NhcxError ? error.code : 'HANDLER_FAILED'
      const message = error instanceof NhcxError ? error.message : 'Clinic OS could not act on this message.'
      await this.prisma.nhcxMessage.update({ where: { id }, data: { status: 'failed', processedAt: now, claimedAt: null, errorCode: code, errorMessage: clip(message) } })
    }
  }

  // A protocol error or a status answer about one of our messages: recorded on that message.
  private async onProtocolAnswer(message: ReceivedMessage) {
    if (!message.answers) return
    const details = message.header['x-hcx-error_details']
    const error = details && typeof details === 'object' ? (details as { code?: unknown; message?: unknown }) : null
    await this.prisma.nhcxMessage.update({
      where: { id: message.answers.id },
      data: {
        protocolStatus: clip(String(message.header['x-hcx-status']), 30),
        ...(error || message.action === 'error'
          ? {
              status: 'failed',
              errorCode: clip(typeof error?.code === 'string' ? error.code : 'NHCX_ERROR', 60),
              errorMessage: clip(typeof error?.message === 'string' ? error.message : 'NHCX reported an error for this message.'),
            }
          : {}),
      },
    })
    if (error || message.action === 'error') await this.failed(message.answers.id)
  }

  // ─── For people ─────────────────────────────────────────────────────────────

  async list(access: AccessContext, query: { claimId?: string; direction?: 'outgoing' | 'incoming'; status?: string; limit: number; before?: Date }) {
    const rows = await this.prisma.nhcxMessage.findMany({
      where: {
        orgId: access.orgId,
        ...(access.branchScope === 'all' ? {} : { branchId: { in: [...access.branchScope] } }),
        ...(query.claimId ? { claimId: query.claimId } : {}),
        ...(query.direction ? { direction: query.direction } : {}),
        ...(query.status ? { status: query.status as never } : {}),
        ...(query.before ? { createdAt: { lt: query.before } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: query.limit,
      select: LIST_SELECT,
    })
    return rows
  }

  private async owned(access: AccessContext, id: string) {
    const row = await this.prisma.nhcxMessage.findFirst({
      where: { id, orgId: access.orgId, ...(access.branchScope === 'all' ? {} : { branchId: { in: [...access.branchScope] } }) },
      select: { id: true, branchId: true, direction: true, status: true, apiCallId: true, recipientCode: true, action: true, claimId: true, policyId: true },
    })
    if (!row) throw notFound('NHCX message not found.')
    return row
  }

  // Sends a failed message again with the same header: the exchange sees the same api_call_id.
  async retry(access: AccessContext, id: string, actorUserId: string, client: ClientInfo) {
    const row = await this.owned(access, id)
    if (row.direction !== 'outgoing' || row.status !== 'failed') throw conflict('NOT_RETRYABLE', 'Only an outgoing message that failed can be sent again.')
    // A claim's or policy's step is sent again from the claim or policy, with a fresh bundle and thread.
    if (row.claimId || row.policyId) throw conflict('RESEND_FROM_CLAIM', 'Send this again from the claim or policy, so it goes with what they hold now.')
    const updated = await this.prisma.nhcxMessage.update({ where: { id }, data: { status: 'queued', nextAttemptAt: new Date(), attempts: 0, errorCode: null, errorMessage: null }, select: LIST_SELECT })
    await this.audit.record({ action: 'nhcx.message.retried', entityType: 'nhcx_message', entityId: id, orgId: access.orgId, actorUserId, details: { action: row.action } }, client)
    return updated
  }

  // Asks the exchange where one of our messages is. The answer arrives on on_status.
  async statusCheck(access: AccessContext, id: string, actorUserId: string, client: ClientInfo) {
    const row = await this.owned(access, id)
    if (row.direction !== 'outgoing' || row.action === 'status') throw conflict('NOT_CHECKABLE', 'Only a message Clinic OS sent can be checked.')
    const created = await this.enqueue({
      orgId: access.orgId,
      branchId: row.branchId,
      action: 'status',
      recipientCode: row.recipientCode,
      status: 'request.initiated',
      correlationId: row.apiCallId,
      claimId: row.claimId,
      policyId: row.policyId,
      payload: '',
      createdById: actorUserId,
    })
    await this.audit.record({ action: 'nhcx.message.status_checked', entityType: 'nhcx_message', entityId: id, orgId: access.orgId, actorUserId, details: {} }, client)
    return created
  }
}

// A receipt that says the exchange refused the message even though it answered 2xx.
export function readReceiptError(receipt: unknown): { code: string; message: string } | null {
  const record = (receipt ?? {}) as { error?: { code?: unknown; message?: unknown } | null; result?: { protocol_status?: unknown } | null }
  const code = typeof record.error?.code === 'string' && record.error.code.trim() ? record.error.code.trim() : null
  if (!code && record.result?.protocol_status !== 'request.error') return null
  const message = typeof record.error?.message === 'string' && record.error.message.trim() ? record.error.message.trim() : 'NHCX did not accept the message.'
  return { code: clip(code ?? 'REQUEST_ERROR', 60), message: clip(message) }
}

function plainProtocolHeader(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  return typeof (body as Record<string, unknown>)['x-hcx-correlation_id'] === 'string' ? (body as Record<string, unknown>) : null
}

function parsePayload(plaintext: string): unknown {
  if (!plaintext) return null
  try {
    return JSON.parse(plaintext)
  } catch {
    return plaintext
  }
}
