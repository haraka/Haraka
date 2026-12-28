/** `fetch` as the clients use it; tests pass a cookie-keeping wrapper. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/**
 * A failed API call. `type` is the RFC 9457 problem type token when the server sent one (s-auth, onboard), else
 * `http-<status>`; `detail` is the server's explanation, if any.
 */
export class ApiError extends Error {
  readonly status: number
  readonly type: string
  readonly detail: string | undefined
  /** The parsed JSON body of the response, when it had one. */
  readonly body: unknown
  constructor(status: number, type: string, detail?: string, body?: unknown) {
    super(detail ? `${type}: ${detail}` : type)
    this.name = 'ApiError'
    this.status = status
    this.type = type
    this.detail = detail
    this.body = body
  }

  /** Problem details, the server core's `{ error }` JSON, or plain text. */
  static async from(res: Response): Promise<ApiError> {
    const type = (res.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? ''
    const text = await res.text().catch(() => '')
    if (type === 'application/problem+json' || type === 'application/json') {
      try {
        const body = JSON.parse(text) as { type?: unknown; detail?: unknown; error?: unknown }
        const detail =
          typeof body.detail === 'string' ? body.detail : typeof body.error === 'string' ? body.error : undefined
        return new ApiError(res.status, typeof body.type === 'string' ? body.type : `http-${res.status}`, detail, body)
      } catch {
        // not JSON after all: fall through to the text form
      }
    }
    return new ApiError(res.status, `http-${res.status}`, text.trim() || undefined)
  }
}

/** The problem type of a request that got no answer (offline, refused, reset): the browser's own message is English-only and cryptic. */
export const NETWORK_ERROR = 'network'

/** `fetch`, with a request that gets no answer thrown as an `ApiError` of type {@link NETWORK_ERROR}. */
export async function reach(fetchImpl: FetchLike, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchImpl(url, init)
  } catch {
    throw new ApiError(0, NETWORK_ERROR)
  }
}

const SAFE = new Set(['GET', 'HEAD'])

export interface ApiClientOptions {
  /** The API root, e.g. `/api/v1` (or an absolute URL). */
  readonly base: string
  /** The session's CSRF token, sent as `X-CSRF-Token` on every unsafe request. */
  readonly csrf: () => string | null
  readonly fetch?: FetchLike
  /** A `401 unauthenticated` problem: the session is gone. Not called for other 401s (the core's operator check). */
  readonly onUnauthenticated?: () => void
}

/** JSON over the admin API with the session cookie and the CSRF header. */
export class ApiClient {
  readonly #base: string
  readonly #csrf: () => string | null
  readonly #fetch: FetchLike
  readonly #onUnauthenticated: () => void

  constructor(opts: ApiClientOptions) {
    this.#base = opts.base.replace(/\/+$/, '')
    this.#csrf = opts.csrf
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init))
    this.#onUnauthenticated = opts.onUnauthenticated ?? (() => {})
  }

  /** The address of `path` (below the base), for a link the browser follows with the session cookie. */
  url = (path: string): string => `${this.#base}${path}`

  /**
   * The raw response for `path` (below the base); throws `ApiError` unless 2xx. `body` is sent as JSON, or as it is
   * with `contentType` (a CSV upload).
   */
  async request(method: string, path: string, body?: unknown, contentType?: string): Promise<Response> {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = contentType ?? 'application/json'
    const token = this.#csrf()
    if (!SAFE.has(method) && token !== null) headers['x-csrf-token'] = token
    const res = await reach(this.#fetch, `${this.#base}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: contentType === undefined ? JSON.stringify(body) : String(body) }),
    })
    if (res.ok) return res
    const err = await ApiError.from(res)
    if (err.status === 401 && err.type === 'unauthenticated') this.#onUnauthenticated()
    throw err
  }

  /** The JSON body, or undefined for 204. */
  async json<T>(method: string, path: string, body?: unknown, contentType?: string): Promise<T> {
    const res = await this.request(method, path, body, contentType)
    if (res.status === 204) return undefined as T
    return (await res.json()) as T
  }

  get = <T>(path: string): Promise<T> => this.json<T>('GET', path)
  post = <T>(path: string, body: unknown = {}): Promise<T> => this.json<T>('POST', path, body)
  put = <T>(path: string, body: unknown = {}): Promise<T> => this.json<T>('PUT', path, body)
  patch = <T>(path: string, body: unknown): Promise<T> => this.json<T>('PATCH', path, body)
  delete = (path: string): Promise<void> => this.json<void>('DELETE', path)
  text = async (path: string): Promise<string> => (await this.request('GET', path)).text()
}

/** A path segment, percent-encoded (addresses and CIDRs carry `@` and `/`). */
export const seg = (s: string): string => encodeURIComponent(s)
