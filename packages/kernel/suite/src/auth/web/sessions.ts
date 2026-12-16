import { createHash, randomBytes } from 'node:crypto'
import type { AuthIdentity, Cancellable, KeyValueStore, PrincipalId } from 'haraka/core'
import type { TokenVerifier } from 'haraka/sasl'

export interface WebSession {
  readonly principal: PrincipalId
  readonly username: string
  readonly credential: AuthIdentity['credential']
  readonly mechanism: string
  /** `cookie` sessions need the CSRF token on unsafe requests; `bearer` ones never set a cookie. */
  readonly kind: 'cookie' | 'bearer'
  readonly csrf: string
  readonly createdAt: number
  readonly seenAt: number
  /** The principal's credential generation when this was created; a bump revokes every older session. */
  readonly generation: number
  /** The last time the holder proved a credential on this session (a sign-in, `/auth/reauth`). Absent: never. */
  readonly authAt?: number
  /** The app password it was made from: revoking that ends the session. */
  readonly credentialId?: string
}

export interface SessionStoreOptions {
  readonly kv: KeyValueStore
  /** Revoked after this long without a request. */
  readonly idleMs: number
  /** Revoked this long after login, used or not. */
  readonly absoluteMs: number
  readonly now?: () => number
}

const tokenKey = (token: string) => `auth:session:${createHash('sha256').update(token).digest('hex')}`
const generationKey = (principal: PrincipalId) => `auth:generation:${principal}`
const TOKEN = /^hks_[A-Za-z0-9_-]{43}$/

/**
 * Opaque web session tokens in the KV service (Redis on a cluster). The KV holds only a hash of the token, so a KV
 * dump does not log anyone in. Sliding idle expiry with an absolute cap. Each principal has a credential generation
 * (`Credentials.changed` bumps it): sessions, OAuth grants and protocol logins made under an older one are over.
 */
export class SessionStore {
  readonly #kv: KeyValueStore
  readonly #idleMs: number
  readonly #absoluteMs: number
  readonly #now: () => number

  constructor(options: SessionStoreOptions) {
    this.#kv = options.kv
    this.#idleMs = options.idleMs
    this.#absoluteMs = options.absoluteMs
    this.#now = options.now ?? Date.now
  }

  async generation(principal: PrincipalId, signal?: Cancellable): Promise<number> {
    return Number((await this.#kv.get(generationKey(principal), signal)) ?? 0)
  }

  /** `credentialId`: the app password the identity logged in with. */
  async create(
    identity: Pick<AuthIdentity, 'principal' | 'username' | 'credential' | 'mechanism'>,
    kind: WebSession['kind'],
    signal?: Cancellable,
    credentialId?: string | null,
  ): Promise<{ token: string; session: WebSession }> {
    const token = `hks_${randomBytes(32).toString('base64url')}`
    const now = this.#now()
    const session: WebSession = {
      principal: identity.principal,
      username: identity.username,
      credential: identity.credential,
      mechanism: identity.mechanism,
      kind,
      csrf: randomBytes(24).toString('base64url'),
      createdAt: now,
      seenAt: now,
      authAt: now,
      generation: await this.generation(identity.principal, signal),
      ...(credentialId ? { credentialId } : {}),
    }
    await this.#kv.set(tokenKey(token), JSON.stringify(session), this.#ttlSeconds(session, now), signal)
    return { token, session }
  }

  #ttlSeconds(session: WebSession, now: number): number {
    const end = Math.min(now + this.#idleMs, session.createdAt + this.#absoluteMs)
    return Math.max(1, Math.ceil((end - now) / 1000))
  }

  /** `touch: false` checks without refreshing the idle timer (a long session re-checking the token it opened with). */
  async get(token: string, signal?: Cancellable, touch = true): Promise<WebSession | null> {
    if (!TOKEN.test(token)) return null
    const raw = await this.#kv.get(tokenKey(token), signal)
    if (!raw) return null
    const session = JSON.parse(raw) as WebSession
    const now = this.#now()
    if (now - session.seenAt > this.#idleMs || now - session.createdAt > this.#absoluteMs) return null
    // a session made from an app password lasts as long as the app password (WebAuth checks it), like its other uses
    if (!session.credentialId && session.generation < (await this.generation(session.principal, signal))) return null
    // Refresh the idle timer at most every tenth of it: one KV write per few requests, not per request.
    if (touch && now - session.seenAt > this.#idleMs / 10) {
      const next = { ...session, seenAt: now }
      await this.#kv.set(tokenKey(token), JSON.stringify(next), this.#ttlSeconds(next, now), signal)
      return next
    }
    return session
  }

  /** Records that the session's holder just proved a credential again. */
  async reauthenticated(token: string, signal?: Cancellable): Promise<WebSession | null> {
    const session = await this.get(token, signal, false)
    if (!session) return null
    const now = this.#now()
    const next = { ...session, authAt: now }
    await this.#kv.set(tokenKey(token), JSON.stringify(next), this.#ttlSeconds(next, now), signal)
    return next
  }

  async revoke(token: string, signal?: Cancellable): Promise<boolean> {
    return TOKEN.test(token) ? this.#kv.delete(tokenKey(token), signal) : false
  }

  /**
   * Starts a new credential generation: every session, grant and login of the principal made before ends, except the
   * session `keep` (the one that made the change), which moves to the new generation. Only `Credentials.changed`
   * calls this.
   */
  async revokeAll(principal: PrincipalId, keep?: string | null, signal?: Cancellable): Promise<void> {
    // Kept, without a TTL: a generation that left the store would revive what it ended. OAuth grants renew on use and
    // a protocol login lasts as long as its connection, so no finite TTL outlives them; there is one key per principal.
    // incr, not get + set: two changes at once must each start their own generation, or both kept sessions stay
    const next = await this.#kv.incr(generationKey(principal), 1, { keep: true }, signal)
    if (!keep || !TOKEN.test(keep)) return
    const raw = await this.#kv.get(tokenKey(keep), signal)
    const session = raw ? (JSON.parse(raw) as WebSession) : null
    if (session?.principal !== principal) return
    const kept = { ...session, generation: next }
    await this.#kv.set(tokenKey(keep), JSON.stringify(kept), this.#ttlSeconds(kept, this.#now()), signal)
  }

  /** Session tokens as bearer tokens for OAUTHBEARER/XOAUTH2 (a webmail's own token on IMAP, for example). */
  verifier(): TokenVerifier {
    return {
      name: 'web-session',
      verify: async (token, signal) => {
        const session = await this.get(token, signal)
        // an app password's token would escape the app password's protocol scopes
        if (!session || session.credential === 'app-password') return null
        return { principal: session.principal, live: async (s) => (await this.get(token, s, false)) !== null }
      },
    }
  }
}
