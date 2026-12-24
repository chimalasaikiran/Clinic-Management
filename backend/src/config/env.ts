import { isIP } from 'node:net'
import { z } from 'zod'

const csv = z.string().transform((value) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
)

const bool = z.enum(['true', 'false']).transform((value) => value === 'true')

const postgresUrl = z
  .string({ error: 'is required' })
  .min(1, 'is required')
  .refine((value) => /^postgres(ql)?:\/\//.test(value), 'must be a postgresql:// connection string')
  .refine((value) => !/USER:PASSWORD|ep-XXXX/.test(value), 'still contains the placeholder from backend.env.example')

// Express's named ranges, or single addresses and CIDR blocks.
const PROXY_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal'])
const trustProxy = z.union([
  z.coerce.number().int().min(0),
  csv.pipe(
    z
      .array(z.string().refine((entry) => PROXY_RANGES.has(entry) || isIP(entry.split('/')[0]!) !== 0, 'must be a hop count, or loopback, linklocal, uniquelocal, addresses and CIDR blocks'))
      .min(1),
  ),
])

const EMAILJS_KEYS = ['EMAILJS_SERVICE_ID', 'EMAILJS_TEMPLATE_ID', 'EMAILJS_PUBLIC_KEY', 'EMAILJS_PRIVATE_KEY'] as const

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(4000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

    // Pooled Neon connection for the running API. Migrations use DIRECT_URL through prisma.config.ts.
    DATABASE_URL: postgresUrl,
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    // Longest a transaction may run. Every statement is a round trip, so a distant database region needs more.
    DATABASE_TX_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(10_000),

    CORS_ORIGINS: csv.pipe(z.array(z.url()).min(1)),
    APP_URL: z.url(),

    TOKEN_PEPPER: z.string({ error: 'is required' }).min(32, 'must be at least 32 characters'),

    SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(24 * 60).default(30),
    SESSION_MAX_AGE_HOURS: z.coerce.number().positive().max(24 * 30).default(12),
    COOKIE_SECURE: bool.default(false),
    COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('lax'),

    // Email delivery: EmailJS (all four EMAILJS_ values) or SMTP (SMTP_URL + MAIL_FROM). Neither: printed to the console.
    SMTP_URL: z.string().optional(),
    MAIL_FROM: z.string().optional(),
    EMAILJS_SERVICE_ID: z.string().optional(),
    EMAILJS_TEMPLATE_ID: z.string().optional(),
    EMAILJS_PUBLIC_KEY: z.string().optional(),
    EMAILJS_PRIVATE_KEY: z.string().optional(),

    // Phone sign-in for both apps: the Firebase project that sends and checks the SMS codes. The API uses the id to check
    // the tokens that project signs. Without it, app sign-in answers "not set up".
    FIREBASE_PROJECT_ID: z.string().regex(/^[a-z][a-z0-9-]{4,29}$/, 'is the project ID from the Firebase console, such as my-clinic-1a2b3').optional(),
    // Development only: the local Firebase Authentication emulator, whose tokens are not signed.
    FIREBASE_AUTH_EMULATOR_HOST: z.string().optional(),
    // Patient app sessions: how long an unused phone stays signed in, and the most any sign-in lasts.
    // Staff app sessions: long enough for a shift, short enough that a lost phone stops working within days.
    STAFF_APP_SESSION_IDLE_HOURS: z.coerce.number().int().min(1).max(72).default(12),
    STAFF_APP_SESSION_MAX_DAYS: z.coerce.number().int().min(1).max(30).default(7),
    PATIENT_SESSION_IDLE_DAYS: z.coerce.number().int().min(1).max(90).default(30),
    PATIENT_SESSION_MAX_DAYS: z.coerce.number().int().min(1).max(365).default(90),

    // Which proxies may set X-Forwarded-For, so req.ip (rate limits, audit log) is the caller and not a proxy. A number
    // trusts that many hops; a list trusts proxies by address. Render receives requests through Cloudflare and its own
    // private network, so there the list is `loopback,linklocal,uniquelocal` plus Cloudflare's published ranges.
    TRUST_PROXY: trustProxy.default(0),

    // Messaging (Growth). The key encrypts each organisation's WhatsApp, SMS and email credentials: 32 random bytes,
    // base64. Without it no channel can be connected. The worker sends queued messages; tests turn it off.
    MESSAGING_SECRET_KEY: z
      .string()
      .optional()
      .refine((value) => !value || Buffer.from(value, 'base64').length === 32, 'must be 32 random bytes, base64-encoded'),
    MESSAGING_WORKER: bool.default(true),
    // Online payments. Each clinic connects its own Razorpay account in the admin panel; no key is set here. Live keys
    // are refused until this is true, so a server cannot take real money before testing is finished. The worker asks
    // Razorpay about payments and refunds whose webhook or app callback never arrived; the tests run it by hand.
    RAZORPAY_LIVE_MODE: bool.default(false),
    RAZORPAY_WORKER: bool.default(true),
    // Where providers reach this API, shown on the Channels screen as the webhook address (an https tunnel in development).
    PUBLIC_API_URL: z.url().optional(),
    // Calls PUBLIC_API_URL every ten minutes so a free Render instance never sleeps (it does not always wake again).
    KEEP_AWAKE: bool.default(false),
    // Neon's direct (unpooled) connection, used only to LISTEN for live updates from other API instances.
    REALTIME_DATABASE_URL: postgresUrl.optional(),

    // ABDM (ABHA, health records exchange). Clinic OS is one ABDM integrator: the client ID and secret come from the ABDM
    // sandbox (or, after approval, production) and are shared by every clinic; each branch adds its own HFR facility ID.
    // Without a client ID the ABDM features stay off. ABDM_SECRET_KEY (32 random bytes, base64) encrypts the personal
    // data ABDM exchanges carry while they are kept; the worker sends queued calls and the tests turn it off.
    ABDM_ENVIRONMENT: z.enum(['sandbox', 'production']).default('sandbox'),
    ABDM_CLIENT_ID: z.string().trim().max(200).optional(),
    ABDM_CLIENT_SECRET: z.string().max(500).optional(),
    // The gateway (HIE-CM) host. Sandbox: https://dev.abdm.gov.in. Production must be set explicitly.
    ABDM_GATEWAY_URL: z.url().refine((value) => value.startsWith('https://'), 'must use https').optional(),
    // X-CM-ID: "sbx" in the sandbox, "abdm" in production.
    ABDM_CM_ID: z.string().trim().regex(/^[a-z]{2,20}$/, 'is the consent manager suffix, such as sbx or abdm').optional(),
    // The ABHA service (M1) host. Sandbox: https://abhasbx.abdm.gov.in. ABDM has not published the production host in
    // the sources checked, so production has no default: without it ABHA creation and verification stay off.
    ABDM_ABHA_URL: z.url().refine((value) => value.startsWith('https://'), 'must use https').optional(),
    // The PHR app host the counter QR codes for Scan & Share point at. Sandbox: https://phrsbx.abdm.gov.in.
    ABDM_PHR_URL: z.url().refine((value) => value.startsWith('https://'), 'must use https').optional(),
    ABDM_SECRET_KEY: z
      .string()
      .optional()
      .refine((value) => !value || Buffer.from(value, 'base64').length === 32, 'must be 32 random bytes, base64-encoded'),
    ABDM_WORKER: bool.default(true),
    // How long request and callback bodies are kept (encrypted) after they are settled, for troubleshooting.
    ABDM_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    // NHCX (claims exchange) uses the same ABDM client and session. Sandbox hosts are defaulted; production hosts
    // (https://apisprod.nha.gov.in/hcx and .../pmjay/hcx/participanthcxservice per NHA's docs) must be set explicitly.
    NHCX_EXCHANGE_URL: z.url().refine((value) => value.startsWith('https://'), 'must use https').optional(),
    NHCX_REGISTRY_URL: z.url().refine((value) => value.startsWith('https://'), 'must use https').optional(),

    // Lists the demo accounts (npm run demo:seed) and their passwords on the sign-in page. Leave off wherever real
    // clinics sign in.
    DEMO_ACCOUNTS: bool.default(false),

    // Local time zone of the clinics: appointment slots and dates are shown and generated in this zone.
    CLINIC_TIMEZONE: z
      .string()
      .default('Asia/Kolkata')
      .refine((zone) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: zone })
          return true
        } catch {
          return false
        }
      }, 'must be an IANA time zone such as Asia/Kolkata'),
  })
  .superRefine((env, ctx) => {
    const problem = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message })

    if (env.COOKIE_SAMESITE === 'none' && !env.COOKIE_SECURE) problem('COOKIE_SAMESITE', '"none" requires COOKIE_SECURE=true')
    if (env.KEEP_AWAKE && !env.PUBLIC_API_URL) problem('KEEP_AWAKE', 'requires PUBLIC_API_URL')

    const emailJs = EMAILJS_KEYS.filter((key) => env[key])
    if (emailJs.length > 0 && emailJs.length < EMAILJS_KEYS.length) {
      for (const key of EMAILJS_KEYS) if (!env[key]) problem(key, 'is required when any EMAILJS_ setting is set')
    }
    if (env.ABDM_CLIENT_ID || env.ABDM_CLIENT_SECRET) {
      if (!env.ABDM_CLIENT_ID) problem('ABDM_CLIENT_ID', 'is required when ABDM_CLIENT_SECRET is set')
      if (!env.ABDM_CLIENT_SECRET) problem('ABDM_CLIENT_SECRET', 'is required when ABDM_CLIENT_ID is set')
      if (!env.ABDM_SECRET_KEY) problem('ABDM_SECRET_KEY', 'is required when ABDM is connected')
      if (env.ABDM_ENVIRONMENT === 'production') {
        if (!env.ABDM_GATEWAY_URL) problem('ABDM_GATEWAY_URL', 'must be set explicitly for production')
        if (!env.ABDM_CM_ID) problem('ABDM_CM_ID', 'must be set explicitly for production')
      }
    }
    if (env.NODE_ENV !== 'production') return

    // With the emulator variable set, the Firebase library accepts unsigned tokens: anyone could claim any number.
    if (env.FIREBASE_AUTH_EMULATOR_HOST) problem('FIREBASE_AUTH_EMULATOR_HOST', 'must not be set in production')
    if (!env.COOKIE_SECURE) problem('COOKIE_SECURE', 'must be true in production')
    if (emailJs.length === 0) {
      if (!env.SMTP_URL) problem('SMTP_URL', 'is required in production (or configure the EMAILJS_ settings)')
      if (!env.MAIL_FROM) problem('MAIL_FROM', 'is required in production when sending through SMTP')
    }
    if (!env.APP_URL.startsWith('https://')) problem('APP_URL', 'must use https in production')
    if (env.CORS_ORIGINS.some((origin) => !origin.startsWith('https://'))) problem('CORS_ORIGINS', 'must use https in production')
  })

export type Env = z.infer<typeof schema>

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  // Empty values in an env file mean "not set", so defaults and optional checks apply.
  const values = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''))
  const result = schema.safeParse(values)
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`).join('\n')
    throw new Error(`Invalid backend configuration (check backend/backend.env):\n${problems}`)
  }
  return result.data
}

export const ENV = Symbol('ENV')
