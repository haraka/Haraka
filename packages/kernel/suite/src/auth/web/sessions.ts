import { createHash, randomBytes } from 'node:crypto'
import type { AuthIdentity, Cancellable, KeyValueStore, PrincipalId } from 'haraka/core'
import type { TokenVerifier } from 'haraka/sasl'
import { kvLocked } from '../kv-lock.ts'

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
  /** Signed in with "Keep me signed in": the `remember` lifetimes apply and the cookie outlives the browser. */
  readonly remember?: boolean
}

export interface SessionEnd {
  readonly at: number
  /** The limit that comes first if the session is not used again. */
  readonly because: 'idle' | 'absolute'
}

export interface ListedSession extends SessionEnd {
  /** The start of the token's hash: names a session without being a credential. */
  readonly id: string
  readonly session: WebSession
}

export interface SessionStoreOptions {
  readonly kv: KeyValueStore
  /** Revoked after this long without a request. */
  readonly idleMs: number
  /** Revoked this long after login, used or not. */
  readonly absoluteMs: number
  /** `idleMs` of a session signed in with "Keep me signed in"; default `idleMs`. */
  readonly rememberIdleMs?: number
  /** `absoluteMs` of a session signed in with "Keep me signed in"; default `absoluteMs`. */
  readonly rememberAbsoluteMs?: number
  readonly now?: () => number
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
const sessionKey = (hash: string) => `auth:session:${hash}`
const tokenKey = (token: string) => sessionKey(tokenHash(token))
/**
 * A principal's sessions of one kind: `[token hash, absolute end]`. Bearer sessions (`/auth/token`, MCP calls) have
 * their own index so a script signing in over and over cannot push browser sessions out.
 */
const indexKey = (principal: PrincipalId, kind: WebSession['kind']) =>
  kind === 'cookie' ? `auth:sessions:${principal}` : `auth:sessions:bearer:${principal}`
const indexLockKey = (principal: PrincipalId, kind: WebSession['kind']) =>
  kind === 'cookie' ? `auth:sessions-lock:${principal}` : `auth:sessions-lock:bearer:${principal}`
const INDEX_LOCK_SECONDS = 5
/** Sessions of one kind a principal keeps; a new one past it ends one never used after sign-in, else the least recently used. */
export const MAX_SESSIONS = 50
/** The longest a session's `seenAt` lags its last request: the eviction order is only as fine as this. */
const MAX_TOUCH_MS = 3_600_000
const generationKey = (principal: PrincipalId) => `auth:generation:${principal}`
const TOKEN = /^hks_[A-Za-z0-9_-]{43}$/

/**
 * Opaque web session tokens in the KV service (Redis on a cluster). The KV holds only a hash of the token, so a KV
 * dump does not log anyone in. Sliding idle expiry with an absolute cap, longer for a session that asked to be
 * remembered. Sessions are kept keys (a flood of failure counters must not sign anyone out), so each principal keeps
 * at most `MAX_SESSIONS` of each kind, those never used after sign-in going first, then the least recently used. Each principal has a credential generation
 * (`Credentials.changed` bumps it): sessions, OAuth grants and protocol logins made under an older one are over.
 */
export class SessionStore {
  readonly #kv: KeyValueStore
  readonly #idleMs: number
  readonly #absoluteMs: number
  readonly #rememberIdleMs: number
  readonly #rememberAbsoluteMs: number
  readonly #now: () => number

  constructor(options: SessionStoreOptions) {
    this.#kv = options.kv
    this.#idleMs = options.idleMs
    this.#absoluteMs = options.absoluteMs
    this.#rememberIdleMs = options.rememberIdleMs ?? options.idleMs
    this.#rememberAbsoluteMs = options.rememberAbsoluteMs ?? options.absoluteMs
    this.#now = options.now ?? Date.now
  }

  #idle(session: Pick<WebSession, 'remember'>): number {
    return session.remember ? this.#rememberIdleMs : this.#idleMs
  }

  #absolute(session: Pick<WebSession, 'remember'>): number {
    return session.remember ? this.#rememberAbsoluteMs : this.#absoluteMs
  }

  /** When the session ends if it is not used again. */
  endsAt(session: Pick<WebSession, 'remember' | 'seenAt' | 'createdAt'>): SessionEnd {
    const idle = session.seenAt + this.#idle(session)
    const absolute = session.createdAt + this.#absolute(session)
    return idle < absolute ? { at: idle, because: 'idle' } : { at: absolute, because: 'absolute' }
  }

  absoluteEnd(session: Pick<WebSession, 'remember' | 'createdAt'>): number {
    return session.createdAt + this.#absolute(session)
  }

  async generation(principal: PrincipalId, signal?: Cancellable): Promise<number> {
    return Number((await this.#kv.get(generationKey(principal), signal)) ?? 0)
  }

  /**
   * `credentialId`: the app password the identity logged in with. `authAt`: when the holder last proved a credential,
   * for a session that stands in for another sign-in (MCP's admin calls); default now, null never. `remember`: the
   * holder ticked "Keep me signed in".
   */
  async create(
    identity: Pick<AuthIdentity, 'principal' | 'username' | 'credential' | 'mechanism'>,
    kind: WebSession['kind'],
    signal?: Cancellable,
    credentialId?: string | null,
    authAt?: number | null,
    remember = false,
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
      ...(authAt === null ? {} : { authAt: authAt ?? now }),
      generation: await this.generation(identity.principal, signal),
      ...(credentialId ? { credentialId } : {}),
      ...(remember ? { remember } : {}),
    }
    const hash = tokenHash(token)
    await this.#kv.set(sessionKey(hash), JSON.stringify(session), this.#write(session), signal)
    await this.#track(session, hash, signal)
    return { token, session }
  }

  /** The KV TTL: never shorter than the session's remaining life, so the KV never drops a live session. */
  #write(session: WebSession) {
    return { ttl: Math.max(1, Math.ceil((this.endsAt(session).at - this.#now()) / 1000)), keep: true }
  }

  /**
   * Adds a session to its principal's index. Past `MAX_SESSIONS` the ones already gone (signed out, idle) leave
   * first, then live ones nobody used since signing in (oldest first), then the least recently used. `seenAt` lags
   * use by at most `MAX_TOUCH_MS`.
   */
  async #track(session: WebSession, hash: string, signal?: Cancellable): Promise<void> {
    const { principal, kind } = session
    await kvLocked(
      this.#kv,
      indexLockKey(principal, kind),
      INDEX_LOCK_SECONDS,
      async () => {
        const now = this.#now()
        const raw = await this.#kv.get(indexKey(principal, kind), signal)
        let index = ((raw ? JSON.parse(raw) : []) as [string, number][]).filter(([, until]) => until > now)
        index.push([hash, this.absoluteEnd(session)])
        if (index.length > MAX_SESSIONS) {
          const stored = new Map<string, WebSession>()
          for (const [entry] of index) {
            const raw = await this.#kv.get(sessionKey(entry), signal)
            if (raw) stored.set(entry, JSON.parse(raw) as WebSession)
          }
          index = index.filter(([entry]) => stored.has(entry))
          // Sessions nobody used after signing in go first: a burst of sign-ins must not push out the one in daily use.
          const unused = (entry: string) => {
            const s = stored.get(entry) as WebSession
            return s.seenAt === s.createdAt
          }
          const leastRecent = [...index].sort(
            (x, y) =>
              Number(unused(y[0])) - Number(unused(x[0])) ||
              (stored.get(x[0]) as WebSession).seenAt - (stored.get(y[0]) as WebSession).seenAt,
          )
          const evicted = new Set(leastRecent.slice(0, Math.max(0, index.length - MAX_SESSIONS)).map(([e]) => e))
          for (const entry of evicted) await this.#kv.delete(sessionKey(entry), signal)
          index = index.filter(([entry]) => !evicted.has(entry))
        }
        const furthest = index.reduce((latest, [, until]) => Math.max(latest, until), 0)
        const ttl = Math.ceil((furthest - now) / 1000)
        await this.#kv.set(indexKey(principal, kind), JSON.stringify(index), { ttl, keep: true }, signal)
      },
      signal,
    )
  }

  /** `touch: false` checks without refreshing the idle timer (a long session re-checking the token it opened with). */
  async get(token: string, signal?: Cancellable, touch = true): Promise<WebSession | null> {
    if (!TOKEN.test(token)) return null
    const raw = await this.#kv.get(tokenKey(token), signal)
    if (!raw) return null
    const session = JSON.parse(raw) as WebSession
    const now = this.#now()
    if (now >= this.endsAt(session).at) return null
    // a session made from an app password lasts as long as the app password (WebAuth checks it), like its other uses
    if (!session.credentialId && session.generation < (await this.generation(session.principal, signal))) return null
    // Refresh the idle timer at most every tenth of it, and at least hourly: one KV write per few requests, not per
    // request, while `seenAt` stays fresh enough to tell which session is the least recently used.
    if (touch && now - session.seenAt > Math.min(this.#idle(session) / 10, MAX_TOUCH_MS)) {
      const next = { ...session, seenAt: now }
      await this.#kv.set(tokenKey(token), JSON.stringify(next), this.#write(next), signal)
      return next
    }
    return session
  }

  /** The live sessions of a principal, most recently used first: for the operator's `auth sessions` command. */
  async list(principal: PrincipalId, signal?: Cancellable): Promise<ListedSession[]> {
    const now = this.#now()
    const out: ListedSession[] = []
    for (const kind of ['cookie', 'bearer'] as const) {
      const raw = await this.#kv.get(indexKey(principal, kind), signal)
      for (const [hash] of (raw ? JSON.parse(raw) : []) as [string, number][]) {
        const stored = await this.#kv.get(sessionKey(hash), signal)
        if (!stored) continue
        const session = JSON.parse(stored) as WebSession
        const end = this.endsAt(session)
        if (now >= end.at) continue
        out.push({ id: hash.slice(0, 12), session, ...end })
      }
    }
    return out.sort((x, y) => y.session.seenAt - x.session.seenAt)
  }

  /** Records that the session's holder just proved a credential again. */
  async reauthenticated(token: string, signal?: Cancellable): Promise<WebSession | null> {
    const session = await this.get(token, signal, false)
    if (!session) return null
    const now = this.#now()
    const next = { ...session, authAt: now }
    await this.#kv.set(tokenKey(token), JSON.stringify(next), this.#write(next), signal)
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
    await this.#kv.set(tokenKey(keep), JSON.stringify(kept), this.#write(kept), signal)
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
