import { type Cancellable, HarakaError, type Logger, publishDiagnostic, type SessionId } from 'haraka/core'
import { type Args, isObject } from './args.ts'
import { MethodError, RequestError } from './errors.ts'
import type { CoreLimits, Invocation, JmapPrincipal, JmapRequest, JmapResponse } from './protocol.ts'

export interface MethodContext {
  readonly principal: JmapPrincipal
  readonly using: ReadonlySet<string>
  readonly limits: CoreLimits
  readonly log: Logger
  readonly signal: Cancellable
  /** The origin links to this server start with: the request's own host, else the configured public URL. */
  readonly base: string
  /** Creation id → server id, shared by every call of the request (RFC 8620 §3.3). */
  readonly createdIds: Map<string, string>
  /** `#creationId` → the id it was created as; any other id (and an unknown creation id) unchanged. */
  resolveId(id: string): string
  /**
   * Runs another method as part of this call; its response (or error response) follows this call's, with the same
   * call id. Null when it failed.
   */
  invoke(name: string, args: Args): Promise<Record<string, unknown> | null>
  /** Counts blob and body octets toward the response; `requestTooLarge` once the request's total passes `maxSizeRequest`. */
  spend(octets: number): void
  /** State one method keeps for the whole request, shared by every call in it: made on first use. */
  perRequest<T>(key: symbol, make: () => T): T
}

export type MethodHandler = (args: Args, ctx: MethodContext) => Promise<Record<string, unknown>>

export interface MethodSpec {
  /** The capability the client must list in `using`. */
  readonly capability: string
  readonly handler: MethodHandler
}

export type MethodTable = ReadonlyMap<string, MethodSpec>

export interface DispatchOptions {
  readonly methods: MethodTable
  readonly capabilities: ReadonlySet<string>
  readonly limits: CoreLimits
  readonly principal: JmapPrincipal
  readonly log: Logger
  readonly signal: Cancellable
  /** Where a link to this server starts (`MethodContext.base`); default none. */
  readonly base?: string
  /** Read after the calls ran, so a request that changed the user's accounts reports the new state. */
  readonly sessionState: () => string | Promise<string>
}

/** RFC 8620 §3.3 validation of the Request object; throws the request-level error. */
export function parseRequest(body: unknown, limits: CoreLimits, capabilities: ReadonlySet<string>): JmapRequest {
  if (!isObject(body) || !Array.isArray(body.using) || !Array.isArray(body.methodCalls))
    throw new RequestError('notRequest', 'the body is not a JMAP Request object')
  if (!body.using.every((u) => typeof u === 'string'))
    throw new RequestError('notRequest', 'using must be a list of strings')
  for (const call of body.methodCalls)
    if (
      !Array.isArray(call) ||
      call.length !== 3 ||
      typeof call[0] !== 'string' ||
      !isObject(call[1]) ||
      typeof call[2] !== 'string'
    )
      throw new RequestError('notRequest', 'each method call must be [name, arguments, callId]')
  if (body.createdIds !== undefined && !isObject(body.createdIds))
    throw new RequestError('notRequest', 'createdIds must be an object')
  for (const cap of body.using as string[])
    if (!capabilities.has(cap)) throw new RequestError('unknownCapability', `unknown capability ${cap}`)
  if (body.methodCalls.length > limits.maxCallsInRequest)
    throw new RequestError('limit', `more than ${limits.maxCallsInRequest} method calls`, {
      limit: 'maxCallsInRequest',
    })
  return body as unknown as JmapRequest
}

/** RFC 6901 JSON pointer with the RFC 8620 §3.7 `*` extension: map over an array, flattening array results. */
export function evaluatePointer(value: unknown, pointer: string): unknown {
  if (pointer === '') return value
  if (!pointer.startsWith('/')) throw new MethodError('invalidResultReference', `bad path ${pointer}`)
  const tokens = pointer
    .slice(1)
    .split('/')
    .map((t) => t.replaceAll('~1', '/').replaceAll('~0', '~'))
  let emitted = 0
  const walk = (v: unknown, i: number): unknown => {
    if (i === tokens.length) return v
    const token = tokens[i] as string
    if (Array.isArray(v)) {
      if (token === '*') {
        const out: unknown[] = []
        for (const item of v) {
          const r = walk(item, i + 1)
          const add = Array.isArray(r) ? r.length : 1
          emitted += add
          if (emitted > MAX_POINTER_RESULTS)
            throw new MethodError('invalidResultReference', `${pointer} expands past ${MAX_POINTER_RESULTS} values`)
          if (Array.isArray(r)) out.push(...r)
          else out.push(r)
        }
        return out
      }
      if (!/^(0|[1-9]\d*)$/.test(token) || Number(token) >= v.length)
        throw new MethodError('invalidResultReference', `no element ${token} in ${pointer}`)
      return walk(v[Number(token)], i + 1)
    }
    if (isObject(v) && Object.hasOwn(v, token)) return walk(v[token], i + 1)
    throw new MethodError('invalidResultReference', `${pointer} does not resolve`)
  }
  return walk(value, 0)
}

/** Replaces each `#name` argument with the value its ResultReference points to (RFC 8620 §3.7). */
export function resolveReferences(args: Record<string, unknown>, responses: readonly Invocation[]): Args {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    // JSON makes `__proto__` an own key; assigned below, it would replace the arguments' prototype instead
    if (key === '__proto__' || key === '#__proto__') throw new MethodError('invalidArguments', `bad argument ${key}`)
    if (!key.startsWith('#')) {
      out[key] = value
      continue
    }
    const name = key.slice(1)
    if (Object.hasOwn(args, name)) throw new MethodError('invalidArguments', `both ${name} and ${key} given`)
    if (
      !isObject(value) ||
      typeof value.resultOf !== 'string' ||
      typeof value.name !== 'string' ||
      typeof value.path !== 'string'
    )
      throw new MethodError('invalidResultReference', `${key} is not a ResultReference`)
    const source = responses.find((r) => r[2] === value.resultOf)
    if (!source || source[0] !== value.name)
      throw new MethodError('invalidResultReference', `no ${value.name} response for call ${value.resultOf}`)
    out[name] = evaluatePointer(source[1], value.path)
  }
  return out
}

const MAX_POINTER_RESULTS = 10_000
const MAX_FILTER_DEPTH = 16
const MAX_FILTER_NODES = 256

/** Bounds FilterOperator recursion depth and total nodes across every /query and /queryChanges method. */
function checkFilterTree(filter: unknown): void {
  let nodes = 0
  const walk = (f: unknown, depth: number): void => {
    if (!isObject(f)) return
    if (depth > MAX_FILTER_DEPTH) throw new MethodError('unsupportedFilter', 'filter nested too deeply')
    if (++nodes > MAX_FILTER_NODES) throw new MethodError('unsupportedFilter', 'filter has too many conditions')
    if ('operator' in f && Array.isArray(f.conditions)) for (const c of f.conditions) walk(c, depth + 1)
  }
  walk(filter, 0)
}

/**
 * RFC 8620 §5.1, §5.3, §5.4: the object counts and filter complexity of standard arguments, checked here for every
 * method (after result references resolved) so no handler can forget them.
 */
function checkObjectLimits(name: string, args: Args, limits: CoreLimits): void {
  const verb = name.slice(name.indexOf('/') + 1)
  const keys = (v: unknown) => (isObject(v) ? Object.keys(v).length : 0)
  const list = (v: unknown) => (Array.isArray(v) ? v.length : 0)
  const get = verb === 'get' || verb === 'lookup' ? list(args.ids) : verb === 'parse' ? list(args.blobIds) : 0
  const set =
    verb === 'set'
      ? keys(args.create) + keys(args.update) + list(args.destroy)
      : verb === 'copy'
        ? keys(args.create)
        : verb === 'import'
          ? keys(args.emails)
          : 0
  if (get > limits.maxObjectsInGet)
    throw new MethodError('requestTooLarge', `more than ${limits.maxObjectsInGet} objects (maxObjectsInGet)`)
  if (set > limits.maxObjectsInSet)
    throw new MethodError('requestTooLarge', `more than ${limits.maxObjectsInSet} objects (maxObjectsInSet)`)
  if ((verb === 'query' || verb === 'queryChanges') && isObject(args.filter)) checkFilterTree(args.filter)
}

/** A temporary store failure (process down, lock timeout) is `serverUnavailable`; the client may retry. */
const failure = (err: unknown): MethodError => {
  if (err instanceof MethodError) return err
  if (err instanceof HarakaError && err.temporary) return new MethodError('serverUnavailable', err.message)
  return new MethodError('serverFail', 'internal error')
}

/** Runs the method calls in order (RFC 8620 §3.6); a failed call becomes an `error` response and the rest go on. */
export async function dispatch(request: JmapRequest, opts: DispatchOptions): Promise<JmapResponse> {
  const responses: Invocation[] = []
  const createdIds = new Map(Object.entries(request.createdIds ?? {}))
  const using = new Set(request.using)
  const session = (opts.log.context.conn_id as SessionId | undefined) ?? null
  let spent = 0
  const requestState = new Map<symbol, unknown>()
  const perRequest = <T>(key: symbol, make: () => T): T => {
    if (!requestState.has(key)) requestState.set(key, make())
    return requestState.get(key) as T
  }
  const spend = (octets: number) => {
    spent += octets
    if (spent > opts.limits.maxSizeRequest)
      throw new MethodError(
        'requestTooLarge',
        `the response is over ${opts.limits.maxSizeRequest} octets (maxSizeRequest)`,
      )
  }

  const run = async (name: string, args: Args, callId: string): Promise<Record<string, unknown>> => {
    const spec = opts.methods.get(name)
    if (!spec || !using.has(spec.capability)) throw new MethodError('unknownMethod', `unknown method ${name}`)
    checkObjectLimits(name, args, opts.limits)
    const extra: Invocation[] = []
    const ctx: MethodContext = {
      principal: opts.principal,
      using,
      limits: opts.limits,
      log: opts.log,
      signal: opts.signal,
      base: opts.base ?? '',
      createdIds,
      resolveId: (id) => (id.startsWith('#') ? (createdIds.get(id.slice(1)) ?? id) : id),
      spend,
      perRequest,
      async invoke(next, nextArgs) {
        try {
          const result = await run(next, nextArgs, callId)
          extra.push([next, result, callId])
          return result
        } catch (err) {
          // RFC 8620 §5.4: the implicit call's failure is its own error response; the calling method still succeeds
          extra.push(['error', failure(err).toJSON(), callId])
          return null
        }
      },
    }
    const result = await spec.handler(args, ctx)
    pendingExtra.push(...extra)
    return result
  }
  let pendingExtra: Invocation[] = []

  for (const [name, rawArgs, callId] of request.methodCalls) {
    opts.signal?.throwIfAborted()
    pendingExtra = []
    const started = performance.now()
    // an unknown method name is the client's own text, which the command metric must not take as a label
    const command = opts.methods.has(name) ? name : 'other'
    try {
      const result = await run(name, resolveReferences(rawArgs, responses), callId)
      responses.push([name, result, callId], ...pendingExtra)
      publishDiagnostic('haraka:command', {
        protocol: 'jmap',
        command,
        status: 'ok',
        durationMs: performance.now() - started,
        session,
        txn: null,
      })
    } catch (err) {
      publishDiagnostic('haraka:command', {
        protocol: 'jmap',
        command,
        status: 'error',
        durationMs: performance.now() - started,
        session,
        txn: null,
      })
      const e = failure(err)
      // a client that went away (navigation, push reconnect) aborts its request: not a server fault
      if (e.type === 'serverFail') {
        if (opts.signal?.aborted) opts.log.debug(`${name} aborted`)
        else opts.log.error(`${name} failed`, err as Error)
      }
      responses.push(['error', e.toJSON(), callId], ...pendingExtra)
    }
  }
  return {
    methodResponses: responses,
    ...(request.createdIds !== undefined ? { createdIds: Object.fromEntries(createdIds) } : {}),
    sessionState: await opts.sessionState(),
  }
}
