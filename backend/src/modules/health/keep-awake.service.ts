import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common'
import { ENV, Env } from '../../config/env'

// Under Render's 15-minute idle limit for free instances.
export const KEEP_AWAKE_INTERVAL_MS = 10 * 60_000
const TIMEOUT_MS = 30_000

// A free Render instance sleeps after 15 idle minutes and does not always wake on the next request (it answers 502
// until redeployed). With KEEP_AWAKE on, the API calls its own public address so that it never goes idle.
@Injectable()
export class KeepAwakeService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(KeepAwakeService.name)
  private timer: NodeJS.Timeout | undefined

  constructor(@Inject(ENV) private readonly env: Env) {}

  onApplicationBootstrap() {
    if (!this.env.KEEP_AWAKE || !this.env.PUBLIC_API_URL) return
    this.timer = setInterval(() => void this.ping(), KEEP_AWAKE_INTERVAL_MS)
    this.timer.unref()
  }

  onApplicationShutdown() {
    clearInterval(this.timer)
  }

  async ping() {
    const url = new URL('/health/live', this.env.PUBLIC_API_URL).toString()
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (!response.ok) this.logger.warn(`Keep-awake call to ${url} answered ${response.status}`)
    } catch (error) {
      this.logger.warn({ err: error }, `Keep-awake call to ${url} failed; it is tried again in ten minutes`)
    }
  }
}
