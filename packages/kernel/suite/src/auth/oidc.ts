import type { Cancellable } from 'haraka/core'
import type { JWTVerifyGetKey } from 'jose'
import type { TokenVerifier } from 'haraka/sasl'
import { DirectoryError } from './directory/errors.ts'

export interface OidcOptions {
  /** The `iss` every accepted token carries; discovery reads `<issuer>/.well-known/openid-configuration`. */
  readonly issuer: string
  /**
   * Accepted `aud` values, required: without it a token the issuer made for any other application (a third-party app
   * the user signs in to with the same IdP) would open the mailbox.
   */
  readonly audience: string | readonly string[]
  /** Skips discovery. */
  readonly jwksUri?: string
  /** The claim naming the directory login. Default `email` (then `email_verified` must not be false). */
  readonly usernameClaim?: string
  /** A scope every token must have (space-separated `scope` or `scp` claim). */
  readonly requiredScope?: string
  readonly clockToleranceSeconds?: number
  readonly timeoutMs?: number
  readonly fetch?: typeof fetch
}

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/
const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA', 'Ed25519']

/**
 * OAUTHBEARER/XOAUTH2 and `Authorization: Bearer` JWTs from one OIDC issuer (signature from its JWKS, `iss`, `aud`,
 * `exp`/`nbf`). Answers null for a token that is not a valid JWT from this issuer, so other verifiers can try it; an
 * unreachable issuer is DIRECTORY_UNAVAILABLE (temporary), so the client gets a 4xx and retries.
 */
export function createOidcVerifier(options: OidcOptions): TokenVerifier {
  const issuer = options.issuer.replace(/\/$/, '')
  const audience = [options.audience].flat()
  if (audience.length === 0 || audience.some((a) => !a))
    throw new DirectoryError('DIRECTORY_INVALID', `OIDC issuer ${issuer}: an audience is required`)
  const doFetch = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? 5000
  let keys: Promise<JWTVerifyGetKey> | undefined
  const jwks = (): Promise<JWTVerifyGetKey> => {
    keys ??= (async () => {
      let uri = options.jwksUri
      if (!uri) {
        const res = await doFetch(`${issuer}/.well-known/openid-configuration`, {
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!res.ok) throw new Error(`OIDC discovery answered ${res.status}`)
        uri = ((await res.json()) as { jwks_uri?: string }).jwks_uri
        if (!uri) throw new Error('OIDC discovery has no jwks_uri')
      }
      const { createRemoteJWKSet } = await import('jose')
      return createRemoteJWKSet(new URL(uri), { timeoutDuration: timeoutMs })
    })()
    keys.catch(() => {
      keys = undefined
    })
    return keys
  }
  const claim = options.usernameClaim ?? 'email'
  return {
    name: `oidc:${issuer}`,
    async verify(token: string, signal?: Cancellable) {
      if (!JWT_SHAPE.test(token)) return null
      if (signal?.aborted) throw signal.reason
      let payload: Record<string, unknown>
      // jose loads only for an OIDC issuer: every process imports haraka-suite/auth
      const { errors, jwtVerify } = await import('jose')
      try {
        const verified = await jwtVerify(token, await jwks(), {
          issuer,
          audience,
          algorithms: ALGORITHMS,
          clockTolerance: options.clockToleranceSeconds ?? 30,
        })
        payload = verified.payload
      } catch (err) {
        if (err instanceof errors.JWKSTimeout || !(err instanceof errors.JOSEError)) {
          throw new DirectoryError('DIRECTORY_UNAVAILABLE', `OIDC issuer ${issuer} unreachable`, { cause: err })
        }
        return null
      }
      const login = payload[claim]
      if (typeof login !== 'string' || !login) return null
      if (claim === 'email' && payload.email_verified === false) return null
      if (options.requiredScope) {
        const raw = payload.scope ?? payload.scp
        const scopes = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(' ') : []
        if (!scopes.includes(options.requiredScope)) return null
      }
      return { login }
    },
  }
}
