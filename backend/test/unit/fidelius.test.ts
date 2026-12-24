import { describe, expect, it } from 'vitest'
import { decrypt, encrypt, FideliusError, generateKeys, publicKeyOf, sharedSecret } from '../../src/modules/abdm/fidelius'

// The published test vector from the Fidelius reference implementation's README (github.com/mgrmtech/fidelius-cli).
const REQUESTER = {
  privateKey: 'DMxHPri8d7IT23KgLk281zZenMfVHSdeamq0RhwlIBk=',
  publicKey: 'BAheD5rUqTy4V5xR4/6HWmYpopu5CO+KO8BECS0udNqUTSNo91TIqIIy1A4Vh+F94c+n9vAcwXU2bGcfsI5f69Y=',
  x509PublicKey: 'MIIBMTCB6gYHKoZIzj0CATCB3gIBATArBgcqhkjOPQEBAiB/////////////////////////////////////////7TBEBCAqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqYSRShRAQge0Je0Je0Je0Je0Je0Je0Je0Je0Je0Je0JgtenHcQyGQEQQQqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0kWiCuGaG4oIa04B7dLHdI0UySPU1+bXxhsinpxaJ+ztPZAiAQAAAAAAAAAAAAAAAAAAAAFN753qL3nNZYEmMaXPXT7QIBCANCAAQIXg+a1Kk8uFecUeP+h1pmKaKbuQjvijvARAktLnTalE0jaPdUyKiCMtQOFYfhfeHPp/bwHMF1NmxnH7COX+vW',
  nonce: '6uj1RdDUbcpI3lVMZvijkMC8Te20O4Bcyz0SyivX8Eg=',
}
const SENDER = {
  privateKey: 'AYhVZpbVeX4KS5Qm/W0+9Ye2q3rnVVGmqRICmseWni4=',
  publicKey: 'BABVt+mpRLMXiQpIfEq6bj8hlXsdtXIxLsspmMgLNI1SR5mHgDVbjHO2A+U4QlMddGzqyEidzm1AkhtSxSO2Ahg=',
  nonce: 'lmXgblZwotx+DfBgKJF0lZXtAXgBEYr5khh79Zytr2Y=',
}
const PLAINTEXT = "Wormtail should never have been Potter cottage's secret keeper."
const CIPHERTEXT = 'pzMvVZNNVtJzqPkkxcCbBUWgDEBy/mBXIeT2dJWI16ZAQnnXUb9lI+S4k8XK6mgZSKKSRIHkcNvJpllnBg548wUgavBa0vCRRwdL6kY6Yw=='

const raw = (x509: string) => Buffer.from(x509, 'base64').subarray(-65).toString('base64')

describe('Fidelius encryption', () => {
  it('matches the reference implementation byte for byte', () => {
    const sent = encrypt({ plaintext: PLAINTEXT, privateKey: SENDER.privateKey, peerPublicKey: REQUESTER.publicKey, nonce: SENDER.nonce, peerNonce: REQUESTER.nonce })
    expect(sent).toBe(CIPHERTEXT)
    expect(encrypt({ plaintext: PLAINTEXT, privateKey: SENDER.privateKey, peerPublicKey: REQUESTER.x509PublicKey, nonce: SENDER.nonce, peerNonce: REQUESTER.nonce })).toBe(CIPHERTEXT)
    expect(decrypt({ ciphertext: CIPHERTEXT, privateKey: REQUESTER.privateKey, peerPublicKey: SENDER.publicKey, nonce: REQUESTER.nonce, peerNonce: SENDER.nonce })).toBe(PLAINTEXT)
  })

  it('derives the reference public keys from their private keys', () => {
    expect(publicKeyOf(REQUESTER.privateKey)).toBe(REQUESTER.x509PublicKey)
    expect(raw(publicKeyOf(SENDER.privateKey))).toBe(SENDER.publicKey)
  })

  it('round-trips with freshly generated keys in both directions', () => {
    const hip = generateKeys()
    const hiu = generateKeys()
    expect(Buffer.from(hip.publicKey, 'base64')).toHaveLength(309)
    expect(Buffer.from(hip.nonce, 'base64')).toHaveLength(32)
    expect(publicKeyOf(hip.privateKey)).toBe(hip.publicKey)
    const body = JSON.stringify({ resourceType: 'Bundle', note: 'नमस्ते · ✓' })
    const sealed = encrypt({ plaintext: body, privateKey: hip.privateKey, peerPublicKey: hiu.publicKey, nonce: hip.nonce, peerNonce: hiu.nonce })
    expect(decrypt({ ciphertext: sealed, privateKey: hiu.privateKey, peerPublicKey: hip.publicKey, nonce: hiu.nonce, peerNonce: hip.nonce })).toBe(body)
    expect(decrypt({ ciphertext: sealed, privateKey: hiu.privateKey, peerPublicKey: raw(hip.publicKey), nonce: hiu.nonce, peerNonce: hip.nonce })).toBe(body)
  })

  it('works between a generated key and a reference key', () => {
    const hip = generateKeys()
    const sealed = encrypt({ plaintext: PLAINTEXT, privateKey: hip.privateKey, peerPublicKey: REQUESTER.x509PublicKey, nonce: hip.nonce, peerNonce: REQUESTER.nonce })
    expect(decrypt({ ciphertext: sealed, privateKey: REQUESTER.privateKey, peerPublicKey: hip.publicKey, nonce: REQUESTER.nonce, peerNonce: hip.nonce })).toBe(PLAINTEXT)
  })

  it('gets the same shared secret from the X25519 route and the BigInt route', () => {
    const own = generateKeys()
    const peer = generateKeys()
    expect(sharedSecret(own.privateKey, peer.publicKey).equals(sharedSecret(own.privateKey, peer.publicKey, 'bigint'))).toBe(true)
    expect(sharedSecret(own.privateKey, REQUESTER.publicKey).equals(sharedSecret(own.privateKey, REQUESTER.publicKey, 'bigint'))).toBe(true)
  })

  it('refuses tampered data, wrong keys and malformed input', () => {
    const tampered = Buffer.from(CIPHERTEXT, 'base64')
    tampered[3]! ^= 1
    const base = { privateKey: REQUESTER.privateKey, peerPublicKey: SENDER.publicKey, nonce: REQUESTER.nonce, peerNonce: SENDER.nonce }
    expect(() => decrypt({ ...base, ciphertext: tampered.toString('base64') })).toThrow(FideliusError)
    expect(() => decrypt({ ...base, ciphertext: CIPHERTEXT, peerNonce: REQUESTER.nonce })).toThrow(/did not open/)
    expect(() => decrypt({ ...base, ciphertext: CIPHERTEXT, privateKey: generateKeys().privateKey })).toThrow(/did not open/)
    const offCurve = Buffer.from(SENDER.publicKey, 'base64')
    offCurve[64]! ^= 1
    expect(() => decrypt({ ...base, ciphertext: CIPHERTEXT, peerPublicKey: offCurve.toString('base64') })).toThrow(/not on the curve/)
    expect(() => decrypt({ ...base, ciphertext: CIPHERTEXT, peerPublicKey: Buffer.alloc(91, 1).toString('base64') })).toThrow(/raw or X.509/)
    expect(() => decrypt({ ...base, ciphertext: CIPHERTEXT, nonce: Buffer.alloc(16).toString('base64') })).toThrow(/32 bytes/)
    expect(() => decrypt({ ...base, ciphertext: CIPHERTEXT, privateKey: 'not base64!' })).toThrow(/not base64/)
  })
})
