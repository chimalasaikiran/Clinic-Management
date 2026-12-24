import { Injectable } from '@nestjs/common'

export interface ReceivedCallback {
  id: string
  orgId: string
  branchId: string
  facilityId: string
  // The callback's own REQUEST-ID, which an answer to it (for example on-share) carries in response.requestId.
  requestId: string
  path: string
  transactionId: string | null
  body: unknown
}

export type CallbackHandler = (callback: ReceivedCallback) => Promise<void>

// What each ABDM callback path does once it has been accepted. Features register their handlers here (ABHA in M1,
// linking and data transfer in M2, consent in M3). A callback whose path has no handler is kept as "unhandled", so the
// admin screen can show that ABDM asked and Clinic OS has not answered, instead of showing nothing.
@Injectable()
export class AbdmCallbackHandlers {
  private readonly handlers = new Map<string, CallbackHandler>()

  register(path: string, handler: CallbackHandler) {
    if (this.handlers.has(path)) throw new Error(`An ABDM callback handler is already registered for ${path}`)
    this.handlers.set(path, handler)
  }

  for(path: string): CallbackHandler | null {
    return this.handlers.get(path) ?? null
  }
}
