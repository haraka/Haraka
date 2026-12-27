import { inertType } from '../preview.ts'
import { jmapText } from './client.i18n.ts'
import { SseParser } from './sse.ts'
import {
  CAPABILITY,
  type CoreCapability,
  type Id,
  type Invocation,
  type ResultReference,
  type Session,
  type SetResponse,
  type StateChange,
  type UploadResponse,
} from './types.ts'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface JmapClientOptions {
  /** The session resource (`/.well-known/jmap` or its redirect target). */
  readonly sessionUrl: string
  readonly fetch?: FetchLike
  /** Headers added to every request: the CSRF token for cookie sessions, or `Authorization`. */
  readonly headers?: () => Readonly<Record<string, string>>
  /** Called once per request answered 401, before the request fails. */
  readonly onUnauthenticated?: () => void
  /** The account calls go to when they name none; default: the primary mail account. */
  readonly accountId?: Id
  /**
   * An upload that reports how much it has sent: `fetch` has no upload progress, so the app passes an
   * XMLHttpRequest wrapper. Used only by an `upload` that asks for progress.
   */
  readonly progressFetch?: ProgressFetch
  /** The wait before asking again after "too many requests", times the attempt; default 150 ms. */
  readonly busyBackoffMs?: number
}

export type ProgressFetch = (
  input: string,
  init: RequestInit & { readonly body: Blob },
  onProgress: (sent: number, total: number) => void,
) => Promise<Response>

/**
 * A request-level problem (RFC 8620 §3.6.1, `type` = the problem URN or `http`), a method-level error
 * (§3.6.2, `method` set) or `unauthenticated` / `network`.
 */
export class JmapError extends Error {
  readonly type: string
  readonly status: number | undefined
  readonly method: string | undefined
  /** The limit a `urn:ietf:params:jmap:error:limit` problem names (RFC 8620 §3.6.1), e.g. `maxConcurrentUpload`. */
  readonly limit: string | undefined
  constructor(type: string, message: string, opts: { status?: number; method?: string; limit?: string } = {}) {
    super(message)
    this.name = 'JmapError'
    this.type = type
    this.status = opts.status
    this.method = opts.method
    this.limit = opts.limit
  }
}

/**
 * A refusal whose description names the reason (a limit, a switched-off feature): `errorText` shows that text, not the
 * generic sentence for its type.
 */
export class DescribedError extends JmapError {}

/** The first refusal in a /set response (RFC 8620 §5.3), naming the properties it blames; null when there is none. */
export function setResponseError(res: SetResponse<unknown>): JmapError | null {
  const err = [
    ...Object.values(res.notCreated ?? {}),
    ...Object.values(res.notUpdated ?? {}),
    ...Object.values(res.notDestroyed ?? {}),
  ][0]
  if (err === undefined) return null
  const props = err.properties?.length ? ` (${err.properties.join(', ')})` : ''
  return new JmapError(err.type, `${err.description ?? err.type}${props}`)
}

const LIMIT_PROBLEM = 'urn:ietf:params:jmap:error:limit'
const BUSY_RETRIES = 5

/** The push ping interval asked of the server (RFC 8620 §7.3), in seconds: a longer silence is a dead stream. */
export const PUSH_PING = 30

const USING: Readonly<Record<string, readonly string[]>> = {
  Core: [],
  Mailbox: [CAPABILITY.mail],
  Email: [CAPABILITY.mail],
  Thread: [CAPABILITY.mail],
  SearchSnippet: [CAPABILITY.mail],
  Identity: [CAPABILITY.mail, CAPABILITY.submission],
  EmailSubmission: [CAPABILITY.mail, CAPABILITY.submission],
  VacationResponse: [CAPABILITY.mail, CAPABILITY.vacation],
  Quota: [CAPABILITY.quota],
  FileNode: [CAPABILITY.filenode],
  SieveScript: [CAPABILITY.sieve],
  ContactCard: [CAPABILITY.contacts],
  AddressBook: [CAPABILITY.contacts],
  Calendar: [CAPABILITY.calendars],
  CalendarEvent: [CAPABILITY.calendars],
  ParticipantIdentity: [CAPABILITY.calendars],
  CalendarEventNotification: [CAPABILITY.calendars],
  Principal: [CAPABILITY.principals],
  ShareNotification: [CAPABILITY.principals],
  Delegation: [CAPABILITY.delegation],
  WebmailSettings: [CAPABILITY.webmail],
  ImageProxy: [CAPABILITY.webmail],
  MaskedEmail: [CAPABILITY.masked],
  BookingPage: [CAPABILITY.booking],
  Booking: [CAPABILITY.booking],
}

/** The capabilities a method needs in `using`; unknown types get only core. */
export function capabilitiesFor(method: string): readonly string[] {
  if (method === 'CalendarEvent/parse') return [CAPABILITY.calendarsParse]
  return USING[method.slice(0, method.indexOf('/'))] ?? []
}

/** RFC 6570 level 1 expansion, as RFC 8620 §2 requires for downloadUrl, uploadUrl and eventSourceUrl. */
export function expandTemplate(template: string, vars: Readonly<Record<string, string>>): string {
  return template.replace(/\{([^}]+)\}/g, (_, name: string) =>
    encodeURIComponent(vars[name] ?? '').replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
  )
}

interface PendingCall {
  readonly method: string
  readonly args: Record<string, unknown>
  readonly id: string
  /** Resolve with every response of the call, not only its own. */
  readonly all?: boolean
  resolve(value: unknown): void
  reject(err: unknown): void
}

/** A handle on one call of a batch: `ref` builds a back-reference (RFC 8620 §3.7) to its result. */
export interface CallHandle<T> {
  readonly id: string
  readonly result: Promise<T>
  ref(path: string): ResultReference
}

export class Batch {
  readonly #client: JmapClient
  readonly #calls: PendingCall[] = []
  constructor(client: JmapClient) {
    this.#client = client
  }

  call<T = Record<string, unknown>>(method: string, args: Record<string, unknown>): CallHandle<T> {
    const id = this.#client.nextCallId()
    let resolve!: (v: unknown) => void
    let reject!: (e: unknown) => void
    const result = new Promise<T>((res, rej) => {
      resolve = res as (v: unknown) => void
      reject = rej
    })
    // A caller that awaits only the last call of a batch must not see an unhandled rejection from an earlier one.
    result.catch(() => {})
    this.#calls.push({ method, args, id, resolve, reject })
    return { id, result, ref: (path) => ({ resultOf: id, name: method, path }) }
  }

  send(signal?: AbortSignal): Promise<void> {
    return this.#client.send(this.#calls.splice(0), signal)
  }
}

interface SessionWaiter {
  readonly promise: Promise<Session>
}

/**
 * JMAP over HTTP (RFC 8620): the session, method calls batched per microtask, uploads, downloads and push over
 * an event stream. One account: the primary mail account.
 */
export class JmapClient {
  readonly #options: JmapClientOptions
  readonly #fetch: FetchLike
  #session: Session | undefined
  #sessionLoad: SessionWaiter | undefined
  #queue: PendingCall[] = []
  #flushScheduled = false
  #callSeq = 0
  #pushHeard = 0
  #pushDrop: (() => void) | undefined

  constructor(options: JmapClientOptions) {
    this.#options = options
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init))
  }

  get session(): Session {
    if (this.#session === undefined) throw new JmapError('notConnected', 'connect() first')
    return this.#session
  }

  get accountId(): Id {
    if (this.#options.accountId !== undefined) return this.#options.accountId
    const id = this.session.primaryAccounts[CAPABILITY.mail]
    if (id === undefined) throw new JmapError('noMailAccount', jmapText.t('error.noAccount'))
    return id
  }

  get core(): CoreCapability {
    return this.session.capabilities[CAPABILITY.core] as CoreCapability
  }

  /** The user's own account (the primary mail account), whichever account this client defaults to. */
  get ownAccountId(): Id {
    const id = this.session.primaryAccounts[CAPABILITY.mail]
    if (id === undefined) throw new JmapError('noMailAccount', jmapText.t('error.noAccount'))
    return id
  }

  /**
   * A client on the same session whose calls default to another account (a shared account, RFC 9670 §1.4); it
   * shares nothing else, so push stays with this one.
   */
  forAccount(accountId: Id): JmapClient {
    const c = new JmapClient({ ...this.#options, fetch: this.#fetch, accountId })
    c.#session = this.#session
    return c
  }

  hasCapability(uri: string): boolean {
    return this.#session !== undefined && uri in this.#session.capabilities
  }

  nextCallId(): string {
    this.#callSeq += 1
    return `c${this.#callSeq}`
  }

  /** Fetches the session resource; later calls share one load until it settles. */
  connect(signal?: AbortSignal): Promise<Session> {
    if (this.#sessionLoad !== undefined) return this.#sessionLoad.promise
    const promise = this.#loadSession(signal).finally(() => {
      this.#sessionLoad = undefined
    })
    this.#sessionLoad = { promise }
    return promise
  }

  async #loadSession(signal?: AbortSignal): Promise<Session> {
    const res = await this.#http(this.#options.sessionUrl, { method: 'GET', signal })
    const raw = (await res.json()) as Session
    const base = res.url || this.#options.sessionUrl
    // new URL() percent-encodes the braces of a relative template; put them back.
    const resolve = (u: string): string => new URL(u, base).href.replace(/%7B/gi, '{').replace(/%7D/gi, '}')
    this.#session = {
      ...raw,
      apiUrl: resolve(raw.apiUrl),
      downloadUrl: resolve(raw.downloadUrl),
      uploadUrl: resolve(raw.uploadUrl),
      eventSourceUrl: resolve(raw.eventSourceUrl),
    }
    return this.#session
  }

  async #http(url: string, init: RequestInit, send = this.#fetch): Promise<Response> {
    let res: Response
    try {
      res = await send(url, {
        ...init,
        credentials: 'same-origin',
        headers: { ...init.headers, ...this.#options.headers?.() },
      })
    } catch (err) {
      if (init.signal?.aborted) throw err
      throw new JmapError('network', (err as Error).message)
    }
    if (res.status === 401) {
      this.#options.onUnauthenticated?.()
      throw new JmapError('unauthenticated', jmapText.t('error.expired'), { status: 401 })
    }
    if (!res.ok) throw await problem(res)
    return res
  }

  /** One method call, sent with every other call made in the same microtask. */
  call<T = Record<string, unknown>>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    return this.#enqueue<T>(method, args, false)
  }

  /**
   * One method call and the responses it adds after its own (RFC 8620 §3.4), e.g. the implicit Email/set of
   * EmailSubmission/set with onSuccessUpdateEmail (RFC 8621 §7.5).
   */
  callAll(method: string, args: Record<string, unknown> = {}): Promise<[name: string, args: unknown][]> {
    return this.#enqueue(method, args, true)
  }

  #enqueue<T>(method: string, args: Record<string, unknown>, all: boolean): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#queue.push({ method, args, id: this.nextCallId(), all, resolve: resolve as (v: unknown) => void, reject })
      if (this.#flushScheduled) return
      this.#flushScheduled = true
      queueMicrotask(() => {
        this.#flushScheduled = false
        this.send(this.#queue.splice(0)).catch(() => {})
      })
    })
  }

  batch(): Batch {
    return new Batch(this)
  }

  /** Sends calls in as few requests as `maxCallsInRequest` allows; settles every call's promise. */
  async send(calls: readonly PendingCall[], signal?: AbortSignal): Promise<void> {
    if (calls.length === 0) return
    try {
      if (this.#session === undefined) await this.connect(signal)
      const max = Math.max(1, this.core.maxCallsInRequest)
      for (let i = 0; i < calls.length; i += max) await this.#request(calls.slice(i, i + max), signal)
    } catch (err) {
      for (const c of calls) c.reject(err)
      throw err
    }
  }

  async #request(calls: readonly PendingCall[], signal?: AbortSignal): Promise<void> {
    const accountId = this.accountId
    const using = new Set<string>([CAPABILITY.core])
    const methodCalls: Invocation[] = calls.map((c) => {
      for (const u of capabilitiesFor(c.method)) using.add(u)
      // quotas of files are left out of a Quota answer unless the request names the filenode capability (RFC 9425 §4.1)
      if (c.method.startsWith('Quota/') && this.hasCapability(CAPABILITY.filenode)) using.add(CAPABILITY.filenode)
      const args = c.method.startsWith('Core/') || 'accountId' in c.args ? c.args : { accountId, ...c.args }
      return [c.method, args, c.id]
    })
    const res = await this.#whenRoom(() =>
      this.#http(this.session.apiUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ using: [...using], methodCalls }),
        signal,
      }),
    )
    const body = (await res.json()) as { methodResponses: Invocation[]; sessionState?: string }
    // A method may answer with several responses (RFC 8620 §3.4, e.g. /copy with onSuccessDestroyOriginal);
    // the first one is the call's own.
    const byId = Map.groupBy(body.methodResponses, ([, , id]) => id)
    for (const call of calls) {
      const responses = byId.get(call.id)
      if (responses === undefined) {
        call.reject(new JmapError('serverFail', jmapText.t('error.noResponse'), { method: call.method }))
        continue
      }
      const [name, args] = responses[0] as Invocation
      if (name === 'error') {
        const type = String(args.type ?? 'serverFail')
        call.reject(new JmapError(type, String(args.description ?? type), { method: call.method }))
      } else call.resolve(call.all ? responses.map(([n, a]) => [n, a]) : args)
    }
    if (body.sessionState !== undefined && body.sessionState !== this.#session?.state) this.connect().catch(() => {})
  }

  /** Uploads `blob` (RFC 8620 §6.1). `onProgress` asks for the upload to report its progress (see `progressFetch`). */
  /**
   * Runs a request again, a moment later, while the server answers that too many of the user's requests are in
   * flight (`maxConcurrentRequests`, RFC 8620 §3.6.1): several tabs and a busy screen can reach it together.
   */
  async #whenRoom<T>(send: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await send()
      } catch (err) {
        const busy = err instanceof JmapError && err.type === LIMIT_PROBLEM && err.limit === 'maxConcurrentRequests'
        if (!busy || attempt >= BUSY_RETRIES) throw err
        await new Promise((resolve) => setTimeout(resolve, this.#options.busyBackoffMs ?? 150 * attempt))
      }
    }
  }

  async upload(
    blob: Blob,
    signal?: AbortSignal,
    onProgress?: (sent: number, total: number) => void,
  ): Promise<UploadResponse> {
    if (this.#session === undefined) await this.connect(signal)
    const url = expandTemplate(this.session.uploadUrl, { accountId: this.accountId })
    const progress = this.#options.progressFetch
    const send =
      onProgress === undefined || progress === undefined
        ? undefined
        : (input: string, init?: RequestInit) => progress(input, { ...init, body: blob }, onProgress)
    const res = await this.#http(
      url,
      { method: 'POST', headers: { 'content-type': blob.type || 'application/octet-stream' }, body: blob, signal },
      send,
    )
    return (await res.json()) as UploadResponse
  }

  /** `type` is asked for as `inertType(type)`: message bytes never come back as a page or a script. */
  downloadUrl(blobId: Id, name: string, type: string): string {
    return expandTemplate(this.session.downloadUrl, { accountId: this.accountId, blobId, name, type: inertType(type) })
  }

  async download(blobId: Id, name: string, type: string, signal?: AbortSignal): Promise<Blob> {
    const res = await this.#http(this.downloadUrl(blobId, name, type), { method: 'GET', signal })
    // typed here too: the server may not honour the asked-for type
    return new Blob([await res.blob()], { type: inertType(type) })
  }

  /**
   * Push over the event source (RFC 8620 §7.3) until `signal` aborts. Reconnects after a dropped stream with
   * backoff; `onOpen` runs on every (re)connect so the caller can resync whatever changed while disconnected.
   */
  async push(
    onChange: (change: StateChange) => void,
    signal: AbortSignal,
    opts: {
      readonly types?: readonly string[]
      readonly onOpen?: () => void
      readonly backoffMs?: number
      /** Silence after which the connection counts as dead: by default two missed pings. */
      readonly idleMs?: number
      /** Events other than `state`, e.g. `calendarAlert` (draft-35 §6.4), with their parsed data. */
      readonly onEvent?: (event: string, data: unknown) => void
    } = {},
  ): Promise<void> {
    const base = opts.backoffMs ?? 1000
    const idle = opts.idleMs ?? (2 * PUSH_PING + 5) * 1000
    let delay = base
    while (!signal.aborted) {
      // one connection: dropped by the caller's abort, `wakePush`, or a silence longer than `idleMs`
      const conn = new AbortController()
      const stop = (): void => conn.abort()
      signal.addEventListener('abort', stop, { once: true })
      this.#pushDrop = stop
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      const heard = (): void => {
        this.#pushHeard = Date.now()
        clearTimeout(idleTimer)
        idleTimer = setTimeout(stop, idle)
      }
      try {
        heard()
        if (this.#session === undefined) await this.connect(conn.signal)
        const url = expandTemplate(this.session.eventSourceUrl, {
          types: opts.types?.join(',') ?? '*',
          closeafter: 'no',
          ping: String(PUSH_PING),
        })
        const res = await this.#http(url, {
          method: 'GET',
          headers: { accept: 'text/event-stream' },
          signal: conn.signal,
        })
        heard()
        opts.onOpen?.()
        delay = base
        await readEvents(res, conn.signal, heard, (event, data) => {
          if (event === 'state') onChange(JSON.parse(data) as StateChange)
          else if (opts.onEvent !== undefined && event !== 'ping') opts.onEvent(event, parseJson(data))
        })
      } catch (err) {
        if (signal.aborted || (err instanceof JmapError && err.type === 'unauthenticated')) return
      } finally {
        clearTimeout(idleTimer)
      }
      // a dropped connection reconnects at once; a failed or ended one backs off
      await sleep(delay, conn.signal)
      signal.removeEventListener('abort', stop)
      delay = Math.min(delay * 2, 30 * base)
    }
  }

  /**
   * Drops the push connection for an immediate reconnect (and the resync `onOpen` brings), if nothing arrived on
   * it for `quietMs`: a page Safari froze can come back holding a dead connection that never errors.
   */
  wakePush(quietMs = 0): void {
    if (Date.now() - this.#pushHeard >= quietMs) this.#pushDrop?.()
  }
}

async function readEvents(
  res: Response,
  signal: AbortSignal,
  onBytes: () => void,
  onEvent: (event: string, data: string) => void,
): Promise<void> {
  if (res.body === null) return
  const parser = new SseParser()
  const decoder = new TextDecoder()
  const reader = res.body.getReader()
  const cancel = (): void => {
    reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  // `onOpen` may have aborted already
  if (signal.aborted) cancel()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      onBytes()
      for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
        onEvent(ev.event, ev.data)
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

async function problem(res: Response): Promise<JmapError> {
  const text = await res.text()
  try {
    const p = JSON.parse(text) as { type?: string; detail?: string; title?: string; limit?: string }
    if (typeof p.type === 'string')
      return new JmapError(p.type, p.detail ?? p.title ?? `HTTP ${res.status}`, {
        status: res.status,
        ...(typeof p.limit === 'string' ? { limit: p.limit } : {}),
      })
  } catch {
    // not a problem-details body (RFC 7807); fall through to the status line
  }
  return new JmapError('http', `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`, { status: res.status })
}
