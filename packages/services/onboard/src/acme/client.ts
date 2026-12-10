import { setTimeout as sleep } from 'node:timers/promises'
import { readLimitedText } from '@haraka/core/public-net'
import { type AccountKey, b64u, keyAuthorization, signJws } from './jws.ts'

/** RFC 8555 §8.3: HTTP-01 challenge token must be base64url characters only. */
export const ACME_TOKEN = /^[A-Za-z0-9_-]{1,256}$/

/** Upper bound on ACME JSON/PEM responses so a rogue or broken CA cannot OOM the process. */
export const MAX_ACME_RESPONSE_BYTES = 1 << 20

/** RFC 7807 problem document as ACME servers send it (RFC 8555 §6.7). */
export interface AcmeProblem {
  readonly type: string
  readonly detail?: string
  readonly status?: number
  readonly identifier?: { readonly type: string; readonly value: string }
  readonly subproblems?: readonly AcmeProblem[]
}

export class AcmeError extends Error {
  override name = 'AcmeError'
}

/** The server answered with a problem document, or an error status without one (then `type` is `about:blank`). */
export class AcmeProblemError extends AcmeError {
  override name = 'AcmeProblemError'
  readonly problem: AcmeProblem
  readonly status: number
  /** From Retry-After, e.g. on `rateLimited`. */
  readonly retryAfterMs: number | undefined

  constructor(problem: AcmeProblem, status: number, retryAfterMs?: number) {
    const sub = problem.subproblems?.map((p) => `${p.identifier?.value ?? '?'}: ${p.detail ?? p.type}`).join('; ')
    super(`${problem.type}${problem.detail ? `: ${problem.detail}` : ''}${sub ? ` (${sub})` : ''}`)
    this.problem = problem
    this.status = status
    this.retryAfterMs = retryAfterMs
  }

  get type(): string {
    return this.problem.type
  }
}

export const ACME_ERROR = 'urn:ietf:params:acme:error:'

export interface AcmeDirectory {
  readonly newNonce: string
  readonly newAccount: string
  readonly newOrder: string
  readonly meta?: { readonly termsOfService?: string }
}

export interface AcmeIdentifier {
  readonly type: 'dns'
  readonly value: string
}

export type AcmeOrderStatus = 'pending' | 'ready' | 'processing' | 'valid' | 'invalid'

export interface AcmeOrderObject {
  readonly status: AcmeOrderStatus
  readonly identifiers: readonly AcmeIdentifier[]
  readonly authorizations: readonly string[]
  readonly finalize: string
  readonly certificate?: string
  readonly error?: AcmeProblem
}

export interface AcmeChallenge {
  readonly type: string
  readonly url: string
  readonly token: string
  readonly status: 'pending' | 'processing' | 'valid' | 'invalid'
  readonly error?: AcmeProblem
}

export interface AcmeAuthorization {
  readonly identifier: AcmeIdentifier
  readonly status: 'pending' | 'valid' | 'invalid' | 'deactivated' | 'expired' | 'revoked'
  readonly challenges: readonly AcmeChallenge[]
}

/** Where HTTP-01 key authorizations are served from (`/.well-known/acme-challenge/<token>`, RFC 8555 §8.3). */
export interface Http01Responder {
  publish(token: string, keyAuthorization: string): void
  unpublish(token: string): void
}

export interface AcmeClientOptions {
  readonly directoryUrl: string
  readonly accountKey: AccountKey
  readonly fetch?: typeof fetch
  readonly now?: () => number
  /** Poll delay when the server sends no Retry-After. */
  readonly pollIntervalMs?: number
  /** Upper bound on a server's Retry-After while polling. */
  readonly maxRetryAfterMs?: number
  /** Give up polling one authorization or order after this long. */
  readonly pollTimeoutMs?: number
}

export interface ObtainOptions {
  readonly names: readonly string[]
  /** PKCS#10 DER. */
  readonly csr: Uint8Array
  readonly responder: Http01Responder
  readonly signal?: AbortSignal
  /** Each order status the client sees, in order. */
  readonly onStatus?: (status: AcmeOrderStatus, orderUrl: string) => void
}

export interface ObtainedCertificate {
  readonly orderUrl: string
  /** PEM, leaf first. */
  readonly chain: string
}

interface Answer<T> {
  readonly status: number
  readonly headers: Headers
  readonly body: T
}

/** RFC 9110 §10.2.3: delay-seconds or an HTTP-date. */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000
  const at = Date.parse(value)
  return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}

const JOSE = 'application/jose+json'
const PEM_CHAIN = 'application/pem-certificate-chain'

/** An RFC 8555 client for one account key. */
export class AcmeClient {
  readonly #o: Required<Omit<AcmeClientOptions, 'fetch'>> & { fetch: typeof fetch }
  #directory: Promise<AcmeDirectory> | undefined
  readonly #nonces: string[] = []
  #kid: string | undefined

  constructor(options: AcmeClientOptions) {
    this.#o = {
      fetch: options.fetch ?? globalThis.fetch,
      now: options.now ?? Date.now,
      pollIntervalMs: options.pollIntervalMs ?? 2_000,
      maxRetryAfterMs: options.maxRetryAfterMs ?? 30_000,
      pollTimeoutMs: options.pollTimeoutMs ?? 300_000,
      directoryUrl: options.directoryUrl,
      accountKey: options.accountKey,
    }
  }

  get accountUrl(): string | undefined {
    return this.#kid
  }

  directory(signal?: AbortSignal): Promise<AcmeDirectory> {
    this.#directory ??= this.#get<AcmeDirectory>(this.#o.directoryUrl, signal).then((a) => a.body)
    // A failed lookup is retried on the next call.
    this.#directory.catch(() => {
      this.#directory = undefined
    })
    return this.#directory
  }

  /** RFC 8555 §7.3: creates the account or finds the existing one for this key; returns its URL (the `kid`). */
  async account(email?: string, signal?: AbortSignal): Promise<string> {
    if (this.#kid !== undefined) return this.#kid
    const dir = await this.directory(signal)
    const payload = { termsOfServiceAgreed: true, ...(email ? { contact: [`mailto:${email}`] } : {}) }
    const answer = await this.#post<{ status: string }>(dir.newAccount, payload, signal, true)
    const kid = answer.headers.get('location')
    if (kid === null) throw new AcmeError('acme: newAccount answered without a Location')
    this.#kid = kid
    return kid
  }

  async newOrder(names: readonly string[], signal?: AbortSignal): Promise<{ url: string; order: AcmeOrderObject }> {
    const dir = await this.directory(signal)
    const identifiers = names.map((value) => ({ type: 'dns', value }))
    const answer = await this.#post<AcmeOrderObject>(dir.newOrder, { identifiers }, signal)
    const url = answer.headers.get('location')
    if (url === null) throw new AcmeError('acme: newOrder answered without a Location')
    return { url, order: answer.body }
  }

  /** POST-as-GET (RFC 8555 §6.3). */
  async fetchObject<T>(url: string, signal?: AbortSignal): Promise<Answer<T>> {
    return this.#post<T>(url, null, signal)
  }

  /** Publishes every HTTP-01 key authorization, answers the challenges, and waits for each authorization. */
  async authorize(order: AcmeOrderObject, responder: Http01Responder, signal?: AbortSignal): Promise<void> {
    const published: string[] = []
    try {
      await Promise.all(
        order.authorizations.map(async (url) => {
          const { body: authz } = await this.fetchObject<AcmeAuthorization>(url, signal)
          if (authz.status === 'valid') return
          const challenge = authz.challenges.find((c) => c.type === 'http-01')
          if (challenge === undefined)
            throw new AcmeError(`acme: no http-01 challenge offered for ${authz.identifier.value}`)
          if (typeof challenge.token !== 'string' || !ACME_TOKEN.test(challenge.token))
            throw new AcmeError(`acme: invalid http-01 challenge token for ${authz.identifier.value}`)
          responder.publish(challenge.token, keyAuthorization(challenge.token, this.#o.accountKey))
          published.push(challenge.token)
          // RFC 8555 §7.5.1: the client signals readiness with an empty JSON object.
          await this.#post(challenge.url, {}, signal)
          const done = await this.#poll<AcmeAuthorization>(url, (a) => a.status !== 'pending', signal)
          if (done.status !== 'valid') {
            const failed = done.challenges.find((c) => c.error !== undefined)?.error
            if (failed) throw new AcmeProblemError(failed, failed.status ?? 403)
            throw new AcmeError(`acme: authorization for ${done.identifier.value} is ${done.status}`)
          }
        }),
      )
    } finally {
      for (const token of published) responder.unpublish(token)
    }
  }

  async finalize(
    orderUrl: string,
    order: AcmeOrderObject,
    csr: Uint8Array,
    signal?: AbortSignal,
  ): Promise<AcmeOrderObject> {
    await this.#post(order.finalize, { csr: b64u(csr) }, signal)
    return this.#poll<AcmeOrderObject>(orderUrl, (o) => o.status === 'valid' || o.status === 'invalid', signal)
  }

  async downloadCertificate(url: string, signal?: AbortSignal): Promise<string> {
    const answer = await this.#post<string>(url, null, signal, false, PEM_CHAIN)
    return answer.body
  }

  async obtain(o: ObtainOptions): Promise<ObtainedCertificate> {
    const { signal } = o
    await this.account(undefined, signal)
    let { url, order } = await this.newOrder(o.names, signal)
    o.onStatus?.(order.status, url)
    if (order.status === 'pending') {
      await this.authorize(order, o.responder, signal)
      order = await this.#poll<AcmeOrderObject>(url, (x) => x.status !== 'pending', signal)
      o.onStatus?.(order.status, url)
    }
    if (order.status === 'ready') {
      order = await this.finalize(url, order, o.csr, signal)
      o.onStatus?.(order.status, url)
    }
    if (order.status !== 'valid' || order.certificate === undefined) {
      if (order.error) throw new AcmeProblemError(order.error, order.error.status ?? 403)
      throw new AcmeError(`acme: order ${url} ended ${order.status}`)
    }
    return { orderUrl: url, chain: await this.downloadCertificate(order.certificate, signal) }
  }

  async #poll<T extends { status: string }>(url: string, done: (t: T) => boolean, signal?: AbortSignal): Promise<T> {
    const deadline = this.#o.now() + this.#o.pollTimeoutMs
    for (;;) {
      const answer = await this.fetchObject<T>(url, signal)
      if (done(answer.body)) return answer.body
      const retryAfter = parseRetryAfter(answer.headers.get('retry-after'), this.#o.now())
      const delay = Math.min(retryAfter ?? this.#o.pollIntervalMs, this.#o.maxRetryAfterMs)
      if (this.#o.now() + delay > deadline)
        throw new AcmeError(`acme: ${url} still ${answer.body.status} after ${this.#o.pollTimeoutMs} ms`)
      // Only an abort rejects the sleep; reject with the caller's reason (core signal convention).
      await sleep(delay, undefined, { signal }).catch(() => {
        throw (signal as AbortSignal).reason
      })
    }
  }

  async #nonce(signal?: AbortSignal): Promise<string> {
    const pooled = this.#nonces.pop()
    if (pooled !== undefined) return pooled
    const dir = await this.directory(signal)
    const res = await this.#o.fetch(dir.newNonce, { method: 'HEAD', signal })
    const nonce = res.headers.get('replay-nonce')
    if (nonce === null) throw new AcmeError(`acme: ${dir.newNonce} sent no Replay-Nonce (HTTP ${res.status})`)
    return nonce
  }

  async #get<T>(url: string, signal?: AbortSignal): Promise<Answer<T>> {
    return this.#answer<T>(await this.#o.fetch(url, { signal }), 'application/json')
  }

  async #post<T>(
    url: string,
    payload: unknown,
    signal?: AbortSignal,
    useJwk = false,
    accept = 'application/json',
    retried = false,
  ): Promise<Answer<T>> {
    const nonce = await this.#nonce(signal)
    const keyId = useJwk || this.#kid === undefined ? { jwk: this.#o.accountKey.jwk } : { kid: this.#kid }
    const body = JSON.stringify(signJws(this.#o.accountKey, { ...keyId, nonce, url }, payload))
    const res = await this.#o.fetch(url, { method: 'POST', headers: { 'content-type': JOSE, accept }, body, signal })
    const fresh = res.headers.get('replay-nonce')
    if (fresh !== null) this.#nonces.push(fresh)
    try {
      return await this.#answer<T>(res, accept)
    } catch (err) {
      // RFC 8555 §6.5: a badNonce answer carries a fresh nonce; retry once with it.
      if (!retried && err instanceof AcmeProblemError && err.type === `${ACME_ERROR}badNonce`)
        return this.#post<T>(url, payload, signal, useJwk, accept, true)
      throw err
    }
  }

  async #answer<T>(res: Response, accept: string): Promise<Answer<T>> {
    const type = res.headers.get('content-type') ?? ''
    const text = await readLimitedText(res, MAX_ACME_RESPONSE_BYTES)
    if (!res.ok) {
      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), this.#o.now())
      const problem: AcmeProblem = type.startsWith('application/problem+json')
        ? (JSON.parse(text) as AcmeProblem)
        : { type: 'about:blank', detail: `HTTP ${res.status} ${text.slice(0, 200)}`.trim() }
      throw new AcmeProblemError(problem, res.status, retryAfterMs)
    }
    if (accept === PEM_CHAIN) {
      if (!type.startsWith(PEM_CHAIN)) throw new AcmeError(`acme: certificate download answered ${type || 'no type'}`)
      return { status: res.status, headers: res.headers, body: text as T }
    }
    return { status: res.status, headers: res.headers, body: JSON.parse(text) as T }
  }
}
