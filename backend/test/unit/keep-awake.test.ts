import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadEnv } from '../../src/config/env'
import { KEEP_AWAKE_INTERVAL_MS, KeepAwakeService } from '../../src/modules/health/keep-awake.service'

const env = (extra: Record<string, string> = {}) =>
  loadEnv({
    DATABASE_URL: 'postgresql://app:secret@ep-example-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require',
    CORS_ORIGINS: 'http://localhost:5173',
    APP_URL: 'http://localhost:5173',
    TOKEN_PEPPER: 'a'.repeat(40),
    ...extra,
  })

describe('keep-awake', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('calls the public health address every ten minutes when on', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const service = new KeepAwakeService(env({ KEEP_AWAKE: 'true', PUBLIC_API_URL: 'https://api.example.com' }))
    service.onApplicationBootstrap()

    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_INTERVAL_MS - 1)
    expect(fetchMock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledWith('https://api.example.com/health/live', expect.anything())
    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_INTERVAL_MS)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    service.onApplicationShutdown()
  })

  it('does nothing when off, and survives a failed call', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    vi.stubGlobal('fetch', fetchMock)
    const off = new KeepAwakeService(env({ PUBLIC_API_URL: 'https://api.example.com' }))
    off.onApplicationBootstrap()
    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_INTERVAL_MS * 2)
    expect(fetchMock).not.toHaveBeenCalled()

    const on = new KeepAwakeService(env({ KEEP_AWAKE: 'true', PUBLIC_API_URL: 'https://api.example.com' }))
    await expect(on.ping()).resolves.toBeUndefined()
  })
})
