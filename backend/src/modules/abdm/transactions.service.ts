import { randomUUID } from 'node:crypto'
import { Injectable } from '@nestjs/common'
import { AuditService } from '../../common/audit/audit.service'
import { notFound, unprocessable } from '../../common/errors/app-error'
import type { AccessContext, ClientInfo } from '../../common/utils/request'
import { Db, PrismaService } from '../../database/prisma.service'
import type { AbdmCallbackStatus, AbdmTransactionStatus } from '../../generated/prisma/client'
import { AbdmGateway } from './gateway.client'
import { openJson, sealJson } from './sealed'

export interface QueuedCall {
  orgId: string | null
  branchId?: string | null
  facilityId?: string | null
  operation: string
  method: 'GET' | 'POST' | 'PATCH' | 'PUT'
  path: string
  body?: unknown
  // Extra headers such as X-HIP-ID. Stored encrypted with the body: some (X-LINK-TOKEN) are credentials.
  headers?: Record<string, string>
  expectsCallback?: boolean
  createdById?: string | null
}

export interface StoredRequest {
  body?: unknown
  headers?: Record<string, string>
}

export interface ListQuery {
  status?: string
  page: number
  pageSize: number
}

// A transaction that can be sent again by a person: it did not succeed, and its request body is still held.
const RETRYABLE: AbdmTransactionStatus[] = ['failed', 'unknown', 'timed_out']

@Injectable()
export class AbdmTransactionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AbdmGateway,
    private readonly audit: AuditService,
  ) {}

  private get key() {
    const key = this.gateway.settings.key
    if (!key) throw unprocessable('ABDM_KEY_MISSING', 'Set ABDM_SECRET_KEY on the server before ABDM calls can be queued.')
    return key
  }

  // Queues a call for the worker. Pass the transaction (db) so the call is queued only if the change that needs it
  // commits. The REQUEST-ID is fixed now: it is the idempotency key ABDM deduplicates on.
  async enqueue(call: QueuedCall, db: Db = this.prisma) {
    const stored: StoredRequest = { body: call.body, headers: call.headers }
    return db.abdmTransaction.create({
      data: {
        orgId: call.orgId,
        branchId: call.branchId ?? null,
        facilityId: call.facilityId ?? null,
        requestId: randomUUID(),
        operation: call.operation,
        method: call.method,
        path: call.path,
        expectsCallback: call.expectsCallback ?? true,
        payload: sealJson(this.key, stored),
        createdById: call.createdById ?? null,
      },
      select: { id: true, requestId: true },
    })
  }

  // A call made synchronously (for example the connection check), recorded so the history shows it.
  async record(entry: { orgId: string; operation: string; method: string; path: string; requestId: string; ok: boolean; httpStatus: number | null; errorCode?: string | null; errorMessage?: string | null; createdById: string | null; facilityId?: string | null }) {
    const now = new Date()
    await this.prisma.abdmTransaction.create({
      data: {
        orgId: entry.orgId,
        requestId: entry.requestId,
        operation: entry.operation,
        method: entry.method,
        path: entry.path,
        facilityId: entry.facilityId ?? null,
        expectsCallback: false,
        status: entry.ok ? 'completed' : 'failed',
        attempts: 1,
        httpStatus: entry.httpStatus,
        errorCode: entry.errorCode ?? null,
        errorMessage: entry.errorMessage ?? null,
        acceptedAt: entry.ok ? now : null,
        completedAt: entry.ok ? now : null,
        failedAt: entry.ok ? null : now,
        createdById: entry.createdById,
      },
    })
  }

  // The request as queued, for the worker.
  openPayload(sealed: string): StoredRequest {
    return openJson<StoredRequest>(this.key, sealed)
  }

  async counts(orgId: string) {
    const [transactions, callbacks] = await Promise.all([
      this.prisma.abdmTransaction.groupBy({ by: ['status'], where: { orgId }, _count: { _all: true } }),
      this.prisma.abdmCallback.groupBy({ by: ['status'], where: { orgId }, _count: { _all: true } }),
    ])
    const tx = Object.fromEntries(transactions.map((row) => [row.status, row._count._all])) as Partial<Record<AbdmTransactionStatus, number>>
    const cb = Object.fromEntries(callbacks.map((row) => [row.status, row._count._all])) as Partial<Record<AbdmCallbackStatus, number>>
    return {
      queued: (tx.queued ?? 0) + (tx.sending ?? 0),
      awaitingCallback: tx.accepted ?? 0,
      completed: tx.completed ?? 0,
      failed: tx.failed ?? 0,
      unknown: tx.unknown ?? 0,
      timedOut: tx.timed_out ?? 0,
      callbacksUnhandled: cb.unhandled ?? 0,
      callbacksFailed: cb.failed ?? 0,
    }
  }

  // History for the organisation. Request and callback bodies are never listed: they can hold personal data.
  async list(orgId: string, query: ListQuery) {
    const where = { orgId, ...(query.status ? { status: query.status as AbdmTransactionStatus } : {}) }
    const [rows, total] = await Promise.all([
      this.prisma.abdmTransaction.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true, requestId: true, operation: true, method: true, path: true, facilityId: true, status: true, attempts: true, nextAttemptAt: true,
          httpStatus: true, errorCode: true, errorMessage: true, acceptedAt: true, completedAt: true, failedAt: true, createdAt: true, payload: true,
        },
      }),
      this.prisma.abdmTransaction.count({ where }),
    ])
    const items = rows.map(({ payload, ...row }) => ({ ...row, retryable: RETRYABLE.includes(row.status) && payload !== null }))
    return { items, page: query.page, pageSize: query.pageSize, total }
  }

  async callbacks(orgId: string, query: ListQuery) {
    const where = { orgId, ...(query.status ? { status: query.status as AbdmCallbackStatus } : {}) }
    const [rows, total] = await Promise.all([
      this.prisma.abdmCallback.findMany({
        where,
        orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true, requestId: true, path: true, facilityId: true, status: true, headerNames: true, errorCode: true, errorMessage: true, receivedAt: true, processedAt: true,
          transaction: { select: { id: true, operation: true, requestId: true } },
          body: true,
        },
      }),
      this.prisma.abdmCallback.count({ where }),
    ])
    const items = rows.map(({ body, ...row }) => ({ ...row, bodyKept: body !== null }))
    return { items, page: query.page, pageSize: query.pageSize, total }
  }

  // The full body of one callback, for working out an undocumented payload. Every reading is audited.
  async callbackBody(access: AccessContext, id: string, actorUserId: string, client: ClientInfo) {
    const row = await this.prisma.abdmCallback.findFirst({ where: { id, orgId: access.orgId }, select: { id: true, path: true, body: true } })
    if (!row) throw notFound('Callback not found.')
    if (!row.body) throw unprocessable('ABDM_BODY_EXPIRED', 'This callback is older than the retention period; its body is no longer kept.')
    await this.audit.record({ action: 'abdm.callback.viewed', entityType: 'abdm_callback', entityId: row.id, orgId: access.orgId, actorUserId, details: { path: row.path } }, client)
    return { id: row.id, path: row.path, body: openJson(this.key, row.body) }
  }

  // Sends a call again that did not succeed. It goes out under a new REQUEST-ID (ABDM rejects a repeated one); the
  // earlier ids are kept so a late answer to an earlier attempt is still recognised.
  async retry(access: AccessContext, id: string, actorUserId: string, client: ClientInfo) {
    const row = await this.prisma.abdmTransaction.findFirst({ where: { id, orgId: access.orgId }, select: { id: true, status: true, requestId: true, payload: true, operation: true } })
    if (!row) throw notFound('Transaction not found.')
    if (!RETRYABLE.includes(row.status)) throw unprocessable('ABDM_NOT_RETRYABLE', 'Only a failed, unanswered or unconfirmed call can be sent again.')
    if (!row.payload) throw unprocessable('ABDM_BODY_EXPIRED', 'This call is older than the retention period; its request is no longer kept, so it cannot be sent again.')
    const requestId = randomUUID()
    const updated = await this.prisma.abdmTransaction.updateMany({
      where: { id: row.id, status: row.status },
      data: {
        status: 'queued', requestId, previousRequestIds: { push: row.requestId }, attempts: 0, nextAttemptAt: new Date(),
        httpStatus: null, errorCode: null, errorMessage: null, acceptedAt: null, failedAt: null,
      },
    })
    if (updated.count === 0) throw unprocessable('ABDM_CHANGED', 'This call changed while you were looking at it. Reload and try again.')
    await this.audit.record({ action: 'abdm.transaction.retried', entityType: 'abdm_transaction', entityId: row.id, orgId: access.orgId, actorUserId, details: { operation: row.operation, previousRequestId: row.requestId, requestId } }, client)
    return { id: row.id, requestId, status: 'queued' as const }
  }
}
