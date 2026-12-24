import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto'

// Fidelius: the ECDH + AES-GCM scheme ABDM uses to encrypt health information between HIP and HIU
// (reference implementation: github.com/mgrmtech/fidelius-cli, which uses BouncyCastle).
//
// The curve is BouncyCastle's "curve25519": Curve25519 written in short Weierstrass form, so keys travel as
// uncompressed points 04‖X‖Y (raw, or wrapped in an X.509 SubjectPublicKeyInfo with explicit parameters) and
// private keys as Java BigInteger bytes. The shared secret is the Weierstrass x-coordinate of d·Q.
// From it: XOR the two 32-byte nonces, salt = first 20 bytes, iv = last 12 bytes,
// key = HKDF-SHA256(shared, salt, no info, 32 bytes), AES-256-GCM without AAD, ciphertext‖tag in base64.
//
// The Weierstrass curve maps onto Montgomery X25519 by u = x − A/3. Keys this module generates are X25519 keys,
// so their scalar multiplications run in Node's constant-time X25519. A private key from elsewhere that is not in
// X25519's clamped form (the reference test vector's, for instance) goes through the BigInt arithmetic below,
// which is correct but not constant-time; the product only ever uses its own, freshly generated keys.

const P = 2n ** 255n - 19n
const A = 486662n
const mod = (v: bigint) => ((v % P) + P) % P
const pow = (base: bigint, exp: bigint) => {
  let result = 1n
  let b = mod(base)
  let e = exp
  while (e > 0n) {
    if (e & 1n) result = (result * b) % P
    b = (b * b) % P
    e >>= 1n
  }
  return result
}
const inv = (v: bigint) => pow(v, P - 2n)
const A_THIRD = mod(A * inv(3n))
const CURVE_A = mod((3n - A * A) * inv(3n))
const CURVE_B = mod((2n * A ** 3n - 9n * A) * inv(27n))
const G: Point = [mod(9n + A_THIRD), 0x20ae19a1b8a086b4e01edd2c7748d14c923d4d7e6d7c61b229e9c5a27eced3d9n]

// The X.509 header BouncyCastle writes before the 65-byte point: id-ecPublicKey with the curve's explicit
// parameters (p, a, b, G, n, h = 8).
const X509_PREFIX = Buffer.from(
  '308201313081ea06072a8648ce3d02013081de020101302b06072a8648ce3d010102207fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed'
  + '304404202aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa984914a14404207b425ed097b425ed097b425ed097b425ed097b425ed097b4260b5e9c7710c864'
  + '0441042aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad245a20ae19a1b8a086b4e01edd2c7748d14c923d4d7e6d7c61b229e9c5a27eced3d9'
  + '02201000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed020108034200',
  'hex',
)
const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex')

type Point = [bigint, bigint]

export interface FideliusKeys {
  /** Java BigInteger bytes, base64. Keep sealed; never log. */
  privateKey: string
  /** X.509 SubjectPublicKeyInfo, base64: the form sent as keyMaterial.dhPublicKey.keyValue. */
  publicKey: string
  /** 32 random bytes, base64. */
  nonce: string
}

export interface FideliusInput {
  privateKey: string
  /** The other side's public key, raw (04‖X‖Y) or X.509, base64. */
  peerPublicKey: string
  /** This side's nonce. */
  nonce: string
  peerNonce: string
}

export class FideliusError extends Error {}

export function generateKeys(): FideliusKeys {
  const { privateKey } = generateKeyPairSync('x25519')
  const raw = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(X25519_PKCS8.length)
  const scalar = clamp(raw)
  const point = publicPoint(scalar)
  return {
    privateKey: encodeScalar(scalar),
    publicKey: Buffer.concat([X509_PREFIX, encodePoint(point)]).toString('base64'),
    nonce: randomBytes(32).toString('base64'),
  }
}

export function encrypt(input: FideliusInput & { plaintext: string }): string {
  const { key, iv } = sessionKey(input)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  return Buffer.concat([cipher.update(input.plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64')
}

export function decrypt(input: FideliusInput & { ciphertext: string }): string {
  const { key, iv } = sessionKey(input)
  const data = Buffer.from(input.ciphertext, 'base64')
  if (data.length < 16) throw new FideliusError('Encrypted data is too short')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(data.subarray(data.length - 16))
  try {
    return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8')
  } catch {
    throw new FideliusError('Encrypted data did not open with these keys')
  }
}

/** The public key, as X.509 base64, for a private key: lets a stored key pair be checked. */
export function publicKeyOf(privateKey: string): string {
  return Buffer.concat([X509_PREFIX, encodePoint(publicPoint(decodeScalar(privateKey)))]).toString('base64')
}

function sessionKey(input: FideliusInput) {
  const own = decodeBase64(input.nonce, 'nonce')
  const peer = decodeBase64(input.peerNonce, 'peer nonce')
  if (own.length !== 32 || peer.length !== 32) throw new FideliusError('Nonces must be 32 bytes')
  const mixed = Buffer.from(own.map((byte, i) => byte ^ peer[i]!))
  const shared = sharedSecret(input.privateKey, input.peerPublicKey)
  const key = Buffer.from(hkdfSync('sha256', shared, mixed.subarray(0, 20), Buffer.alloc(0), 32))
  return { key, iv: mixed.subarray(mixed.length - 12) }
}

/** x-coordinate of d·Q, 32 bytes big-endian. `path` lets tests check the X25519 and BigInt routes agree. */
export function sharedSecret(privateKey: string, peerPublicKey: string, path: 'auto' | 'bigint' = 'auto'): Buffer {
  const scalar = decodeScalar(privateKey)
  const peer = decodePoint(peerPublicKey)
  let x: bigint
  if (path === 'auto' && isClamped(scalar)) {
    const privateKey = createPrivateKey({ key: Buffer.concat([X25519_PKCS8, littleEndian(scalar)]), format: 'der', type: 'pkcs8' })
    const publicKey = createPublicKey({ key: Buffer.concat([X25519_SPKI, littleEndian(mod(peer[0] - A_THIRD))]), format: 'der', type: 'spki' })
    let u: Buffer
    try {
      u = diffieHellman({ privateKey, publicKey })
    } catch {
      throw new FideliusError('The other side’s public key is not usable')
    }
    x = mod(fromLittleEndian(u) + A_THIRD)
  } else {
    const product = multiply(scalar, peer)
    if (!product) throw new FideliusError('The other side’s public key is not usable')
    x = product[0]
  }
  return Buffer.from(x.toString(16).padStart(64, '0'), 'hex')
}

function publicPoint(scalar: bigint): Point {
  if (isClamped(scalar)) {
    const x = mod(fromLittleEndian(x25519Public(scalar)) + A_THIRD)
    return [x, curveY(x)]
  }
  const point = multiply(scalar, G)
  if (!point) throw new FideliusError('Private key is not usable')
  return point
}

function x25519Public(scalar: bigint) {
  const privateKey = createPrivateKey({ key: Buffer.concat([X25519_PKCS8, littleEndian(scalar)]), format: 'der', type: 'pkcs8' })
  return createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(X25519_SPKI.length)
}

// The y for an x on the curve. Either root gives the same shared secret (d·(−Q) = −(d·Q) has the same x).
function curveY(x: bigint) {
  const v = mod(x ** 3n + CURVE_A * x + CURVE_B)
  let y = pow(v, (P + 3n) / 8n)
  if (mod(y * y) !== v) y = mod(y * pow(2n, (P - 1n) / 4n))
  if (mod(y * y) !== v) throw new FideliusError('Point is not on the curve')
  return y
}

function onCurve([x, y]: Point) {
  return x < P && y < P && mod(y * y) === mod(x ** 3n + CURVE_A * x + CURVE_B)
}

function add(p1: Point | null, p2: Point | null): Point | null {
  if (!p1) return p2
  if (!p2) return p1
  const [x1, y1] = p1
  const [x2, y2] = p2
  if (x1 === x2 && mod(y1 + y2) === 0n) return null
  const slope = x1 === x2 ? mod((3n * x1 * x1 + CURVE_A) * inv(2n * y1)) : mod((y2 - y1) * inv(x2 - x1))
  const x3 = mod(slope * slope - x1 - x2)
  return [x3, mod(slope * (x1 - x3) - y1)]
}

function multiply(scalar: bigint, point: Point): Point | null {
  let result: Point | null = null
  let addend: Point | null = point
  let k = scalar
  while (k > 0n) {
    if (k & 1n) result = add(result, addend)
    addend = add(addend, addend)
    k >>= 1n
  }
  return result
}

const isClamped = (scalar: bigint) => scalar >> 254n === 1n && (scalar & 7n) === 0n

function clamp(raw: Buffer) {
  const bytes = Buffer.from(raw)
  bytes[0]! &= 248
  bytes[31]! &= 127
  bytes[31]! |= 64
  return fromLittleEndian(bytes)
}

function encodeScalar(scalar: bigint) {
  // Java BigInteger.toByteArray: big-endian two's complement, so a leading zero byte when the top bit is set.
  let hex = scalar.toString(16)
  if (hex.length % 2) hex = `0${hex}`
  if (parseInt(hex.slice(0, 2), 16) >= 0x80) hex = `00${hex}`
  return Buffer.from(hex, 'hex').toString('base64')
}

function decodeScalar(value: string) {
  const bytes = decodeBase64(value, 'private key')
  if (bytes.length === 0 || bytes.length > 33 || bytes[0]! >= 0x80) throw new FideliusError('Private key is not in the expected form')
  const scalar = BigInt(`0x${bytes.toString('hex')}`)
  if (scalar === 0n) throw new FideliusError('Private key is not in the expected form')
  return scalar
}

function decodePoint(value: string): Point {
  const bytes = decodeBase64(value, 'public key')
  let raw: Buffer
  if (bytes.length === 65) raw = bytes
  else if (bytes.length === X509_PREFIX.length + 65 && bytes.subarray(0, X509_PREFIX.length).equals(X509_PREFIX)) raw = bytes.subarray(X509_PREFIX.length)
  else throw new FideliusError('Public key is not a Curve25519 key in raw or X.509 form')
  if (raw[0] !== 4) throw new FideliusError('Public key is not an uncompressed point')
  const point: Point = [BigInt(`0x${raw.subarray(1, 33).toString('hex')}`), BigInt(`0x${raw.subarray(33).toString('hex')}`)]
  if (!onCurve(point)) throw new FideliusError('Public key is not on the curve')
  return point
}

function encodePoint([x, y]: Point) {
  return Buffer.concat([Buffer.from([4]), Buffer.from(x.toString(16).padStart(64, '0'), 'hex'), Buffer.from(y.toString(16).padStart(64, '0'), 'hex')])
}

function decodeBase64(value: string, what: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new FideliusError(`The ${what} is not base64`)
  return Buffer.from(value, 'base64')
}

const littleEndian = (v: bigint) => Buffer.from(v.toString(16).padStart(64, '0'), 'hex').reverse()
const fromLittleEndian = (bytes: Buffer) => BigInt(`0x${Buffer.from(bytes).reverse().toString('hex')}`)
