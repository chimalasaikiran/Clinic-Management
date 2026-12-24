import type { Env } from '../../config/env'

// Hosts and consent-manager ids as published in ABDM's sandbox environment (docs.abdm.gov.in, hiecm-sandbox Postman
// environment, checked 2026-12-18). Production values are never defaulted: they must be set in the environment.
export const SANDBOX_GATEWAY_URL = 'https://dev.abdm.gov.in'
export const SANDBOX_CM_ID = 'sbx'
export const SANDBOX_ABHA_URL = 'https://abhasbx.abdm.gov.in'
export const SANDBOX_PHR_URL = 'https://phrsbx.abdm.gov.in'

// ABDM calls <bridge URL><callback path>, for example <bridge URL>/api/v3/hip/token/on-generate-token. The bridge URL
// registered with ABDM is PUBLIC_API_URL followed by this prefix.
export const BRIDGE_PREFIX = 'abdm'

export interface AbdmSettings {
  // A client ID and secret are set: calls to ABDM can be made.
  configured: boolean
  environment: 'sandbox' | 'production'
  gatewayUrl: string | null
  cmId: string | null
  // The ABHA service (M1). Null in production until ABDM_ABHA_URL is set.
  abhaUrl: string | null
  // The PHR app host that counter QR codes open. Null in production until ABDM_PHR_URL is set.
  phrUrl: string | null
  clientId: string | null
  clientSecret: string | null
  // Encrypts request and callback bodies at rest.
  key: Buffer | null
  // What must be registered with ABDM as the bridge URL, or null without PUBLIC_API_URL.
  bridgeUrl: string | null
  workerEnabled: boolean
  retentionDays: number
}

export function abdmSettings(env: Env): AbdmSettings {
  const sandbox = env.ABDM_ENVIRONMENT === 'sandbox'
  return {
    configured: Boolean(env.ABDM_CLIENT_ID && env.ABDM_CLIENT_SECRET),
    environment: env.ABDM_ENVIRONMENT,
    gatewayUrl: (env.ABDM_GATEWAY_URL ?? (sandbox ? SANDBOX_GATEWAY_URL : null))?.replace(/\/+$/, '') ?? null,
    cmId: env.ABDM_CM_ID ?? (sandbox ? SANDBOX_CM_ID : null),
    abhaUrl: (env.ABDM_ABHA_URL ?? (sandbox ? SANDBOX_ABHA_URL : null))?.replace(/\/+$/, '') ?? null,
    phrUrl: (env.ABDM_PHR_URL ?? (sandbox ? SANDBOX_PHR_URL : null))?.replace(/\/+$/, '') ?? null,
    clientId: env.ABDM_CLIENT_ID ?? null,
    clientSecret: env.ABDM_CLIENT_SECRET ?? null,
    key: env.ABDM_SECRET_KEY ? Buffer.from(env.ABDM_SECRET_KEY, 'base64') : null,
    bridgeUrl: env.PUBLIC_API_URL ? `${env.PUBLIC_API_URL.replace(/\/+$/, '')}/${BRIDGE_PREFIX}` : null,
    workerEnabled: env.ABDM_WORKER,
    retentionDays: env.ABDM_RETENTION_DAYS,
  }
}
