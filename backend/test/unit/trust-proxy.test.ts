import express from 'express'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { loadEnv } from '../../src/config/env'

const base = {
  DATABASE_URL: 'postgresql://app:secret@ep-example-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require',
  CORS_ORIGINS: 'http://localhost:5173',
  APP_URL: 'http://localhost:5173',
  TOKEN_PEPPER: 'a'.repeat(40),
}

// The address rate limits and the audit log see, for a request that reached the API through the given proxies.
async function callerIp(trustProxy: string, forwardedFor: string) {
  const app = express()
  app.set('trust proxy', loadEnv({ ...base, TRUST_PROXY: trustProxy }).TRUST_PROXY)
  app.get('/', (req, res) => res.json({ ip: req.ip }))
  const res = await request(app).get('/').set('X-Forwarded-For', forwardedFor)
  return res.body.ip as string
}

// As seen on Render: whatever the caller sent, the caller's public address, Cloudflare, then Render's private network.
const RENDER_CHAIN = '198.51.100.7, 203.0.113.9, 162.159.114.41, 10.25.4.1, 10.29.0.12'

describe('caller address behind proxies', () => {
  it('ends up on a private proxy when only one hop is trusted', async () => {
    expect(await callerIp('1', RENDER_CHAIN)).toBe('10.29.0.12')
  })

  it('stops at Cloudflare when only private networks are trusted', async () => {
    expect(await callerIp('loopback,linklocal,uniquelocal', RENDER_CHAIN)).toBe('162.159.114.41')
  })

  it('finds the caller when Cloudflare is trusted too, ignoring what the caller made up', async () => {
    expect(await callerIp('loopback,linklocal,uniquelocal,162.158.0.0/15,2400:cb00::/32', RENDER_CHAIN)).toBe('203.0.113.9')
  })

  it('ignores the header when no proxy is trusted', async () => {
    expect(await callerIp('0', RENDER_CHAIN)).toMatch(/127\.0\.0\.1/)
  })
})
