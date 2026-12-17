import { banKey, parseAddress } from 'haraka/ban'
import { type Cancellable, HarakaError, type KeyValueStore } from 'haraka/core'

/** Connection facts the HTTP listener knows and a WHATWG Request does not carry. */
export interface ClientInfo {
  readonly ip?: string
  /** True when the request arrived over TLS (directly or from a trusted proxy). */
  readonly secure?: boolean
  readonly sessionId?: string
}

const NO_STORE = { 'cache-control': 'no-store' }

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...NO_STORE, ...headers },
  })
}

/** RFC 9457 problem details. `type` is a stable token clients switch on. */
export function problem(status: number, type: string, detail?: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ type, status, ...(detail ? { detail } : {}) }), {
    status,
    headers: { 'content-type': 'application/problem+json', ...NO_STORE, ...headers },
  })
}

export const noContent = (headers: Record<string, string> = {}): Response =>
  new Response(null, { status: 204, headers: { ...NO_STORE, ...headers } })

export class HttpError extends HarakaError<'HTTP_ERROR'> {
  readonly status: number
  readonly type: string
  constructor(status: number, type: string, message?: string) {
    super('HTTP_ERROR', message ?? type)
    this.status = status
    this.type = type
  }
}

/** The answer to a change that needs `WebAuth.recentSignIn`: the UI asks for the password and calls `/auth/reauth`. */
export const reauthRequired = (): HttpError =>
  new HttpError(403, 'reauth-required', 'confirm your password first (POST /auth/reauth)')

export const MAX_BODY = 64 * 1024

/** A JSON or form body as a flat object; anything else, or more than 64 KiB, is a 400/413. */
export async function readBody(request: Request): Promise<Record<string, unknown>> {
  const length = Number(request.headers.get('content-length') ?? 0)
  if (length > MAX_BODY) throw new HttpError(413, 'body-too-large')
  const text = await request.text()
  if (text.length > MAX_BODY) throw new HttpError(413, 'body-too-large')
  const type = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
  if (type === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(text))
  if (type !== 'application/json') throw new HttpError(415, 'unsupported-media-type', 'send application/json')
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'invalid-json')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new HttpError(400, 'invalid-json', 'expected an object')
  return body as Record<string, unknown>
}

export function stringField(body: Record<string, unknown>, name: string, required: true): string
export function stringField(body: Record<string, unknown>, name: string, required?: false): string | undefined
export function stringField(body: Record<string, unknown>, name: string, required = false): string | undefined {
  const v = body[name]
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpError(400, 'invalid-request', `${name} is required`)
    return undefined
  }
  if (typeof v !== 'string') throw new HttpError(400, 'invalid-request', `${name} must be a string`)
  return v
}

/** An optional JSON boolean; absent is false. */
export function booleanField(body: Record<string, unknown>, name: string): boolean {
  const v = body[name] ?? false
  if (typeof v !== 'boolean') throw new HttpError(400, 'invalid-request', `${name} must be a boolean`)
  return v
}

export function cookies(request: Request): Map<string, string> {
  const out = new Map<string, string>()
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0) out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim())
  }
  return out
}

export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Spends one of `max` requests per `windowSeconds` for the client's address, counted as auto-ban counts it (IPv6: its
 * /64). False once the budget is spent: for unauthenticated requests that store or fetch something.
 */
export async function withinBudget(
  kv: KeyValueStore,
  name: string,
  info: ClientInfo | undefined,
  max: number,
  windowSeconds: number,
  signal?: Cancellable,
): Promise<boolean> {
  const address = parseAddress(info?.ip ?? '')
  const who = address ? banKey(address) : 'unknown'
  return (await kv.incr(`${name}:${who}`, 1, windowSeconds, signal)) <= max
}
