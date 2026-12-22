import { randomBytes } from 'node:crypto'
import {
  type AccountId,
  type Cancellable,
  type Logger,
  type PrincipalId,
  publishDiagnostic,
  type SessionId,
} from 'haraka/core'
import { fileEtag, FilesError } from '#files'
import type { Actor, FilesView, SharingPrincipal } from '#store'
import type { HttpClient } from 'haraka'
import type { DavConfig } from '../config.ts'
import { DavError, errorResponse } from '../http.ts'
import type { DavAuthenticator } from '../handler.ts'
import { fromFilesError } from './errors.ts'
import { evaluateIf, type IfResource, parseIf } from './if-header.ts'
import { lock, unlock } from './locking.ts'
import { errorContext } from './ops.ts'
import { type FilesPath, parseDestination, parseFilesPath } from './paths.ts'
import { get, propfind } from './read.ts'
import { type FilesRequest, type FilesSharing, locate, filesMounts, type RealTarget, type Target } from './resolve.ts'
import { createScratchArea } from './scratch-area.ts'
import { SCRATCH_METHODS, type ScratchMethod } from './scratch-methods.ts'
import { syncCollection } from './sync.ts'
import { copyMove, mkcol, proppatch, put, remove } from './write.ts'
import { READ } from './subject.ts'

export interface FilesHandlerOptions {
  /** Looked up per request: the store service may be listed after this one. */
  readonly sharing: () => FilesSharing
  /** Basic and Bearer only; the cookie of the webmail is refused before the handler sees the request. */
  readonly authenticate: DavAuthenticator
  /** The current `dav.ini` (hot-reloaded). */
  readonly config: () => DavConfig
  readonly log: Logger
  readonly now?: () => number
  /** A directory principal by id: whose lock it is. */
  readonly directoryPrincipal?: (id: PrincipalId, signal: Cancellable) => Promise<SharingPrincipal | null>
}

export type FilesHandler = (request: Request, signal: Cancellable, client?: HttpClient) => Promise<Response>

export const FILES_DAV = '1, 2, 3'
const ALLOW_ROOT = 'OPTIONS, PROPFIND'
const ALLOW = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK, REPORT'

type Method = (req: FilesRequest, target: RealTarget) => Promise<Response>

const METHODS: Readonly<Record<string, Method>> = {
  PROPFIND: propfind,
  PROPPATCH: proppatch,
  GET: (req, target) => get(req, target, false),
  HEAD: (req, target) => get(req, target, true),
  PUT: put,
  MKCOL: mkcol,
  DELETE: remove,
  COPY: (req, target) => copyMove(req, target, false),
  MOVE: (req, target) => copyMove(req, target, true),
  LOCK: lock,
  UNLOCK: unlock,
  REPORT: syncCollection,
}

/** OPTIONS answers before authentication from the shape of the path alone, so it tells nothing of what exists. */
function options(request: Request): Response {
  let path: FilesPath | undefined
  try {
    path = parseFilesPath(new URL(request.url).pathname)?.path
  } catch {
    path = undefined
  }
  return new Response(null, {
    status: 200,
    headers: {
      dav: FILES_DAV,
      'ms-author-via': 'DAV',
      allow: path?.type === 'root' ? ALLOW_ROOT : ALLOW,
      'content-length': '0',
    },
  })
}

export function createFilesHandler(opts: FilesHandlerOptions): FilesHandler {
  const now = opts.now ?? Date.now
  const transfers = new Map<PrincipalId, number>()
  const scratch = createScratchArea()

  async function handle(request: Request, signal: Cancellable, client?: HttpClient): Promise<Response> {
    if (request.method === 'OPTIONS') return options(request)
    const auth = await opts.authenticate(request, client, signal)
    if (!auth.ok) return auth.response
    const { principal } = auth
    const session = `dav-${randomBytes(6).toString('hex')}` as SessionId
    const log = opts.log.child({ conn_id: session, origin: 'dav', account: principal.account })
    const started = performance.now()
    publishDiagnostic('haraka:session:start', { session, protocol: 'dav' })
    const url = new URL(request.url)
    let acting: Promise<Actor> | undefined
    const views = new Map<AccountId, Promise<FilesView>>()
    let mounts: ReturnType<FilesRequest['mounts']> | undefined
    const req: FilesRequest = {
      request,
      url,
      principal,
      config: opts.config(),
      log,
      signal,
      origin: { protocol: 'webdav', principal: principal.id, session },
      now: now(),
      get sharing() {
        return opts.sharing()
      },
      scratch,
      tokens: [],
      actor: () => (acting ??= opts.sharing().actor(principal.id, signal)),
      view(account) {
        let view = views.get(account)
        if (view === undefined) {
          view = req.actor().then((a) => opts.sharing().openFiles(a, account, signal))
          views.set(account, view)
        }
        return view
      },
      mounts: () => (mounts ??= req.actor().then((a) => filesMounts(opts.sharing(), a, signal))),
      displayName: async (id) => (await opts.directoryPrincipal?.(id, signal))?.displayName ?? null,
      async transfer(run) {
        const busy = transfers.get(principal.id) ?? 0
        if (busy >= req.config.files.max_concurrent_transfers) throw new DavError(503, null, { 'retry-after': '1' })
        transfers.set(principal.id, busy + 1)
        try {
          return await run()
        } finally {
          transfers.set(principal.id, (transfers.get(principal.id) ?? 1) - 1)
        }
      },
    }
    let response: Response
    let unexpected: unknown
    try {
      response = await dispatch(req)
    } catch (err) {
      const answer = await failure(req, err)
      if (answer === null) unexpected = err
      response = answer ?? new Response(null, { status: 500 })
    }
    if (!response.headers.has('cache-control')) response.headers.set('cache-control', 'no-cache')
    const durationMs = performance.now() - started
    log.protocol(`${request.method} ${url.pathname} ${response.status} ${Math.round(durationMs)}ms`)
    publishDiagnostic('haraka:command', {
      protocol: 'dav',
      command: request.method,
      status: String(response.status),
      durationMs,
      session,
      txn: null,
    })
    publishDiagnostic('haraka:session:end', { session, protocol: 'dav', durationMs })
    // the listener answers what it knows (413 for a body past the cap, a dropped connection for a silent one) and logs the rest
    if (unexpected !== undefined) throw unexpected
    return response
  }

  /** The `If` header (RFC 4918 §10.4) of every request but LOCK, which reads its own refresh token from it. */
  async function present(req: FilesRequest, target: Target): Promise<void> {
    const header = req.request.headers.get('if')
    if (header === null || req.request.method === 'LOCK') return
    // a name that does not exist yet is covered by the infinite locks of its folder (RFC 4918 §7.4)
    const stateOf = async (t: Target): Promise<IfResource | null> => {
      if (t.type === 'node')
        return {
          tokens: (await t.space.view.locksOn(t.node.id, req.signal)).map((l) => l.token),
          etag: t.node.type === 'file' ? fileEtag(t.node) : null,
        }
      if (t.type === 'scratch') {
        const inherited = (await t.space.view.locksOn(t.parent.id, req.signal)).filter((l) => l.infinite)
        const own = t.entry?.lock ? [t.entry.lock.token] : []
        return {
          tokens: [...inherited.map((l) => l.token), ...own],
          etag: t.entry === null || t.entry.directory ? null : t.entry.etag,
        }
      }
      if (t.type === 'missing' && t.parent !== null) {
        const covering = await t.space.view.locksOn(t.parent.id, req.signal)
        return { tokens: covering.filter((l) => l.infinite).map((l) => l.token), etag: null }
      }
      return null
    }
    const { ok, tokens } = await evaluateIf(parseIf(header), async (tag) => {
      if (tag === null) return stateOf(target)
      try {
        const p = parseDestination(tag, req.url)
        return await stateOf(await locate(req, p.path, p.pathname, p.slash))
      } catch (err) {
        if (err instanceof DavError) return null
        throw err
      }
    })
    if (!ok) throw new DavError(412)
    req.tokens = tokens
  }

  async function dispatch(req: FilesRequest): Promise<Response> {
    const named = req.request.method
    const method = METHODS[named]
    if (method === undefined) throw new DavError(405, null, { allow: ALLOW })
    const parsed = parseFilesPath(req.url.pathname)
    if (parsed === null) throw new DavError(404)
    const target = await locate(req, parsed.path, req.url.pathname, parsed.slash)
    await present(req, target)
    return target.type === 'scratch' ? (SCRATCH_METHODS[named] as ScratchMethod)(req, target) : method(req, target)
  }

  /** The answer to a failure; null for one the listener must answer. */
  async function failure(req: FilesRequest, err: unknown): Promise<Response | null> {
    if (err instanceof DavError) return errorResponse(err)
    if (err instanceof FilesError) {
      const mapped = await fromFilesError(
        err,
        errorContext(req, null, { denied: { href: req.url.pathname, privilege: READ } }),
      )
      if (mapped.status >= 500) req.log.error(`${req.request.method} ${req.url.pathname}: ${err.message}`, err)
      return errorResponse(mapped)
    }
    if (req.signal?.aborted) {
      req.log.debug(`${req.request.method} ${req.url.pathname} aborted`)
      return new Response(null, { status: 499 })
    }
    return null
  }

  return handle
}
