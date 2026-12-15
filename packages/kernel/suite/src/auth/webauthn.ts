import { createHash, createPublicKey, type JsonWebKey, timingSafeEqual, verify } from 'node:crypto'

/** A decoded CBOR item (RFC 8949): the subset WebAuthn uses (no tags, no indefinite lengths, no floats). */
export type Cbor = number | bigint | Uint8Array | string | boolean | null | undefined | Cbor[] | Map<Cbor, Cbor>

export class WebAuthnError extends Error {}

const fail = (message: string): never => {
  throw new WebAuthnError(message)
}

const ARG_WIDTHS: Readonly<Record<number, number>> = { 24: 1, 25: 2, 26: 4, 27: 8 }

/** Decodes one CBOR item at `offset`; returns it and the offset after it. */
export function decodeCbor(bytes: Uint8Array, offset = 0, depth = 0): [Cbor, number] {
  if (depth > 16) fail('CBOR nested too deeply')
  if (offset >= bytes.length) fail('CBOR truncated')
  const initial = bytes[offset] as number
  const major = initial >> 5
  const info = initial & 0x1f
  let pos = offset + 1
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const need = (n: number) => {
    if (pos + n > bytes.length) fail('CBOR truncated')
  }
  let arg: number | bigint = info
  if (info >= 24) {
    const width = ARG_WIDTHS[info] ?? fail(`CBOR additional info ${info} not supported`)
    need(width)
    if (width === 1) arg = bytes[pos] as number
    else if (width === 2) arg = view.getUint16(pos)
    else if (width === 4) arg = view.getUint32(pos)
    else {
      const big = view.getBigUint64(pos)
      arg = big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big
    }
    pos += width
  }
  const length = () => (typeof arg === 'bigint' ? fail('CBOR length too large') : arg)
  switch (major) {
    case 0:
      return [arg, pos]
    case 1:
      return [typeof arg === 'bigint' ? -1n - arg : -1 - arg, pos]
    case 2: {
      const n = length()
      need(n)
      return [bytes.slice(pos, pos + n), pos + n]
    }
    case 3: {
      const n = length()
      need(n)
      return [new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(pos, pos + n)), pos + n]
    }
    case 4: {
      const out: Cbor[] = []
      for (let i = 0, n = length(); i < n; i++) {
        const [item, next] = decodeCbor(bytes, pos, depth + 1)
        out.push(item)
        pos = next
      }
      return [out, pos]
    }
    case 5: {
      const out = new Map<Cbor, Cbor>()
      for (let i = 0, n = length(); i < n; i++) {
        const [key, afterKey] = decodeCbor(bytes, pos, depth + 1)
        const [value, next] = decodeCbor(bytes, afterKey, depth + 1)
        out.set(key, value)
        pos = next
      }
      return [out, pos]
    }
    case 7:
      if (info === 20) return [false, pos]
      if (info === 21) return [true, pos]
      if (info === 22) return [null, pos]
      if (info === 23) return [undefined, pos]
      return fail('CBOR floats and simple values are not supported')
    default:
      return fail('CBOR tags are not supported')
  }
}

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url')
const bytesOf = (v: Cbor, what: string): Uint8Array => (v instanceof Uint8Array ? v : fail(`${what} is not bytes`))

/** RFC 9053 COSE_Key → JWK: EC2 P-256 (ES256, -7), OKP Ed25519 (EdDSA, -8), RSA (RS256, -257). */
export function coseToJwk(key: Map<Cbor, Cbor>): { jwk: JsonWebKey; alg: number } {
  const kty = key.get(1)
  const alg = key.get(3)
  if (kty === 2 && alg === -7 && key.get(-1) === 1) {
    return {
      jwk: { kty: 'EC', crv: 'P-256', x: b64url(bytesOf(key.get(-2), 'x')), y: b64url(bytesOf(key.get(-3), 'y')) },
      alg,
    }
  }
  if (kty === 1 && alg === -8 && key.get(-1) === 6) {
    return { jwk: { kty: 'OKP', crv: 'Ed25519', x: b64url(bytesOf(key.get(-2), 'x')) }, alg }
  }
  if (kty === 3 && alg === -257) {
    return { jwk: { kty: 'RSA', n: b64url(bytesOf(key.get(-1), 'n')), e: b64url(bytesOf(key.get(-2), 'e')) }, alg }
  }
  return fail(`unsupported COSE key (kty ${String(kty)}, alg ${String(alg)})`)
}

export interface AuthenticatorData {
  readonly rpIdHash: Uint8Array
  readonly userPresent: boolean
  readonly userVerified: boolean
  readonly signCount: number
  readonly credential?: { readonly id: Uint8Array; readonly publicKey: Map<Cbor, Cbor> }
}

/** W3C WebAuthn §6.1 authenticator data. */
export function parseAuthenticatorData(data: Uint8Array): AuthenticatorData {
  if (data.length < 37) fail('authenticator data too short')
  const flags = data[32] as number
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const base = {
    rpIdHash: data.subarray(0, 32),
    userPresent: (flags & 0x01) !== 0,
    userVerified: (flags & 0x04) !== 0,
    signCount: view.getUint32(33),
  }
  if ((flags & 0x40) === 0) return base
  if (data.length < 55) fail('attested credential data too short')
  const idLength = view.getUint16(53)
  if (data.length < 55 + idLength) fail('credential id truncated')
  const id = data.subarray(55, 55 + idLength)
  const [publicKey] = decodeCbor(data, 55 + idLength)
  if (!(publicKey instanceof Map)) fail('credential public key is not a COSE map')
  return { ...base, credential: { id, publicKey: publicKey as Map<Cbor, Cbor> } }
}

export interface ClientData {
  readonly type: string
  readonly challenge: string
  readonly origin: string
}

export interface Expected {
  readonly type: 'webauthn.create' | 'webauthn.get'
  readonly challenge: string
  readonly origins: ReadonlySet<string>
  readonly rpId: string
  readonly userVerification: boolean
}

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest()

function checkClientData(raw: Uint8Array, expected: Expected): void {
  let data: ClientData
  try {
    data = JSON.parse(new TextDecoder().decode(raw)) as ClientData
  } catch {
    fail('clientDataJSON is not JSON')
    return
  }
  if (data.type !== expected.type) fail(`clientData type is ${String(data.type)}`)
  const a = Buffer.from(String(data.challenge))
  const b = Buffer.from(expected.challenge)
  if (a.length !== b.length || !timingSafeEqual(a, b)) fail('challenge does not match')
  if (!expected.origins.has(data.origin)) fail(`origin ${String(data.origin)} not allowed`)
}

function checkAuthData(auth: AuthenticatorData, expected: Expected): void {
  if (!timingSafeEqual(Buffer.from(auth.rpIdHash), sha256(expected.rpId))) fail('rpIdHash does not match the RP ID')
  if (!auth.userPresent) fail('user not present')
  if (expected.userVerification && !auth.userVerified) fail('user not verified')
}

/**
 * Registration (§7.1): checks clientData and authData and returns the new credential. Attestation statements are not
 * verified (the RP asks for `attestation: "none"`), so any format is taken as self-asserted.
 */
export function verifyRegistration(
  response: { readonly clientDataJSON: Uint8Array; readonly attestationObject: Uint8Array },
  expected: Expected,
): { id: string; publicKey: JsonWebKey; alg: number; signCount: number } {
  checkClientData(response.clientDataJSON, expected)
  const [attestation] = decodeCbor(response.attestationObject)
  if (!(attestation instanceof Map)) return fail('attestationObject is not a CBOR map')
  const auth = parseAuthenticatorData(bytesOf(attestation.get('authData'), 'authData'))
  checkAuthData(auth, expected)
  if (!auth.credential) return fail('no attested credential data')
  const { jwk, alg } = coseToJwk(auth.credential.publicKey)
  try {
    createPublicKey({ key: jwk, format: 'jwk' })
  } catch {
    fail('credential public key is not a valid key')
  }
  return { id: b64url(auth.credential.id), publicKey: jwk, alg, signCount: auth.signCount }
}

/** Authentication (§7.2): checks clientData, authData and the signature over `authData || SHA-256(clientDataJSON)`. */
export function verifyAssertion(
  response: {
    readonly clientDataJSON: Uint8Array
    readonly authenticatorData: Uint8Array
    readonly signature: Uint8Array
  },
  publicKey: JsonWebKey,
  expected: Expected,
): { signCount: number } {
  checkClientData(response.clientDataJSON, expected)
  const auth = parseAuthenticatorData(response.authenticatorData)
  checkAuthData(auth, expected)
  const signed = Buffer.concat([response.authenticatorData, sha256(response.clientDataJSON)])
  const key = createPublicKey({ key: publicKey, format: 'jwk' })
  const algorithm = publicKey.kty === 'OKP' ? null : 'sha256'
  if (!verify(algorithm, signed, key, response.signature)) fail('signature does not verify')
  return { signCount: auth.signCount }
}
