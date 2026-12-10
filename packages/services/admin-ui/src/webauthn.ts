/**
 * Passkeys (W3C WebAuthn Level 2) between s-auth's JSON (base64url strings) and the browser API (binary buffers).
 * `navigator.credentials` is called by the UI; everything around it lives here.
 */
export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(s.length / 4) * 4, '=')
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function toB64url(b: ArrayBuffer | ArrayBufferView): string {
  const bytes = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
  let bin = ''
  for (const x of bytes) bin += String.fromCharCode(x)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

interface CredentialRef {
  readonly type: 'public-key'
  readonly id: string
}

/** `POST /auth/webauthn/register/options`. */
export interface RegisterOptionsJson {
  readonly challenge: string
  readonly rp: { readonly id: string; readonly name: string }
  readonly user: { readonly id: string; readonly name: string; readonly displayName: string }
  readonly pubKeyCredParams: readonly { readonly type: 'public-key'; readonly alg: number }[]
  readonly timeout: number
  readonly attestation: string
  readonly authenticatorSelection: Readonly<Record<string, unknown>>
  readonly excludeCredentials: readonly CredentialRef[]
}

/** `POST /auth/webauthn/login/options`. */
export interface LoginOptionsJson {
  readonly challenge: string
  readonly rpId: string
  readonly timeout: number
  readonly userVerification: string
  readonly allowCredentials: readonly CredentialRef[]
}

const ref = (c: CredentialRef) => ({ type: c.type, id: fromB64url(c.id) })

/** The `publicKey` member of `navigator.credentials.create()`. */
export function creationOptions(o: RegisterOptionsJson) {
  return {
    ...o,
    challenge: fromB64url(o.challenge),
    user: { ...o.user, id: fromB64url(o.user.id) },
    excludeCredentials: o.excludeCredentials.map(ref),
  }
}

/** The `publicKey` member of `navigator.credentials.get()`. */
export function requestOptions(o: LoginOptionsJson) {
  return { ...o, challenge: fromB64url(o.challenge), allowCredentials: o.allowCredentials.map(ref) }
}

/** What a `PublicKeyCredential` carries that s-auth reads. */
export interface BrowserCredential {
  readonly id: string
  readonly response: {
    readonly clientDataJSON: ArrayBuffer
    readonly attestationObject?: ArrayBuffer
    readonly authenticatorData?: ArrayBuffer
    readonly signature?: ArrayBuffer
    readonly userHandle?: ArrayBuffer | null
  }
}

export interface CredentialJson {
  readonly id: string
  readonly response: Readonly<Record<string, string>>
}

const FIELDS = ['clientDataJSON', 'attestationObject', 'authenticatorData', 'signature', 'userHandle'] as const

/**
 * `PublicKeyCredential.toJSON()` for browsers without it: binary fields as base64url. The fields are named, since a
 * DOM response object keeps them as prototype getters, which `Object.entries` does not see.
 */
export function credentialJson(c: BrowserCredential): CredentialJson {
  const response: Record<string, string> = {}
  for (const k of FIELDS) {
    const v = c.response[k]
    if (v instanceof ArrayBuffer) response[k] = toB64url(v)
  }
  return { id: c.id, response }
}
