import { randomUUID } from 'node:crypto'
import { foldName, quoteEtag } from '#files'
import { grouped, instructions, overwriteOf, xmlBody } from '../common.ts'
import { D, DavError, multistatus, parseDepth, propstatResponse, readBody, xmlResponse } from '../http.ts'
import { H } from './errors.ts'
import { lockTimeout, lockTokenOf, mediaTypeOf, preconditionOf, requestedMtime } from './headers.ts'
import { parseIf } from './if-header.ts'
import { lockBody, MAX_LOCK_BODY, parseLockInfo } from './lock-xml.ts'
import { parseDestination } from './paths.ts'
import { planPropPatch } from './props.ts'
import { folderResponse, MAX_FILES_XML_BODY, propfind, serveFile } from './read.ts'
import { type FilesRequest, locate } from './resolve.ts'
import { SCRATCH_ENTRY_BYTES, type ScratchEntry } from './scratch-area.ts'
import {
  allow,
  canSee,
  checkPath,
  scratchLocks,
  scratchNode,
  scratchScope,
  type ScratchTarget,
  visibleEntry,
} from './scratch.ts'
import { syncCollection } from './sync.ts'
import { BIND, READ, UNBIND, WRITE_CONTENT, WRITE_PROPERTIES } from './subject.ts'

const WRITE_ALLOW = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK'

const scopeOf = (req: FilesRequest, target: ScratchTarget) => scratchScope(req, target.space, target.parent.id)

/** A new entry needs its scratch parent collection, if it has one. */
function requireContainer(req: FilesRequest, target: ScratchTarget): void {
  if (target.path.length < 2) return
  const container = req.scratch.find(scopeOf(req, target), target.path.slice(0, -1), req.now)
  if (container === null || !container.directory) throw new DavError(409)
}

/** The body up to the entry bound; null when it is longer. The rest is read and dropped, so the client sees a normal upload. */
async function boundedBody(request: Request): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength
    if (size <= SCRATCH_ENTRY_BYTES) chunks.push(chunk)
    else chunks.length = 0
  }
  return size > SCRATCH_ENTRY_BYTES ? null : Buffer.concat(chunks)
}

function stateHeaders(entry: ScratchEntry | null): Record<string, string> {
  return entry === null || entry.directory ? {} : { etag: quoteEtag(entry.etag) }
}

export async function scratchGet(req: FilesRequest, target: ScratchTarget, head: boolean): Promise<Response> {
  const entry = visibleEntry(target)
  if (entry.directory) return folderResponse(head)
  const node = scratchNode(entry, target.parent)
  return serveFile(req, node, head, async (range) => {
    const bytes = range === undefined ? entry.bytes : entry.bytes.subarray(range.start, range.end)
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
  })
}

export async function scratchPut(req: FilesRequest, target: ScratchTarget): Promise<Response> {
  const h = req.request.headers
  if (req.url.pathname.endsWith('/') || target.entry?.directory) throw new DavError(405, null, { allow: WRITE_ALLOW })
  checkPath(target.path)
  allow(target, BIND)
  requireContainer(req, target)
  if (h.has('content-range')) throw new DavError(400)
  const encoding = h.get('content-encoding')?.trim().toLowerCase()
  if (encoding !== undefined && encoding !== 'identity') throw new DavError(415)
  const mediaType = mediaTypeOf(req.request)
  const modified = requestedMtime(h.get('x-oc-mtime'), req.now)
  const existing = canSee(target) ? target.entry : null
  const precondition = preconditionOf(req.request, existing && { etag: existing.etag })
  if ((precondition.type === 'absent' && existing) || (precondition.type === 'exists' && !existing))
    throw new DavError(412)
  const scope = scopeOf(req, target)
  const bytes = await req.transfer(() => boundedBody(req.request))
  let stored: ScratchEntry | null = null
  if (bytes === null) req.scratch.remove(scope, target.path, req.now)
  else
    stored = req.scratch.put(
      scope,
      target.path,
      { directory: false, bytes, mediaType: mediaType ?? null, modified: modified ?? req.now },
      req.now,
    )
  return new Response(null, {
    status: existing ? 204 : 201,
    headers: { ...stateHeaders(stored), ...(modified !== null && { 'x-oc-mtime': 'accepted' }) },
  })
}

export async function scratchMkcol(req: FilesRequest, target: ScratchTarget): Promise<Response> {
  if (target.entry !== null) throw new DavError(405, null, { allow: WRITE_ALLOW })
  checkPath(target.path)
  await readBody(req.request, 0, () => new DavError(415))
  allow(target, BIND)
  requireContainer(req, target)
  req.scratch.put(scopeOf(req, target), target.path, { directory: true }, req.now)
  return new Response(null, { status: 201 })
}

export async function scratchRemove(req: FilesRequest, target: ScratchTarget): Promise<Response> {
  visibleEntry(target)
  allow(target, UNBIND)
  req.scratch.remove(scopeOf(req, target), target.path, req.now)
  return new Response(null, { status: 204 })
}

const sameName = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((n, i) => foldName(n) === foldName(b[i] as string))

/** COPY and MOVE between two scratch names. The file tree and the scratch area never mix: anything else is 403. */
export async function scratchCopyMove(req: FilesRequest, source: ScratchTarget, move: boolean): Promise<Response> {
  const entry = visibleEntry(source)
  const h = req.request.headers
  const destination = h.get('destination')
  if (destination === null) throw new DavError(400)
  const parsed = parseDestination(destination, req.url)
  const overwrite = overwriteOf(req.request)
  const depth = parseDepth(h.get('depth'))
  if (move ? depth !== null && depth !== 'infinity' : depth === '1') throw new DavError(400)
  const target = await locate(req, parsed.path, parsed.pathname, parsed.slash)
  if (target.type === 'ghost') throw new DavError(target.depth === 1 ? 403 : 409)
  if (target.type === 'missing' && target.parent === null) throw new DavError(409)
  if (target.type !== 'scratch') throw new DavError(403, H('scratch-name'))
  checkPath(target.path)
  allow(source, move ? UNBIND : READ)
  allow(target, BIND)
  const from = scopeOf(req, source)
  const to = scopeOf(req, target)
  const inside =
    to.space === from.space &&
    to.parent === from.parent &&
    target.path.length >= source.path.length &&
    sameName(target.path.slice(0, source.path.length), source.path)
  if (inside && (entry.directory || sameName(target.path, source.path))) throw new DavError(403)
  requireContainer(req, target)
  const existed = target.entry !== null
  if (existed && !overwrite) throw new DavError(412)
  req.scratch.move({ scope: from, path: source.path }, { scope: to, path: target.path }, req.now, {
    copy: !move,
    recursive: depth !== '0',
  })
  return new Response(null, {
    status: existed ? 204 : 201,
    headers: {
      ...stateHeaders(entry),
      ...(!existed && { location: new URL(parsed.pathname, req.url).href }),
    },
  })
}

const timeoutOf = (req: FilesRequest): number =>
  lockTimeout(req.request.headers.get('timeout'), Math.floor(req.config.files.lock_timeout / 1000))

/** LOCK of a scratch name: a record in memory that nothing enforces. A body creates it, replacing an earlier lock; no body refreshes. */
export async function scratchLock(req: FilesRequest, target: ScratchTarget): Promise<Response> {
  const body = await xmlBody(req.request, MAX_LOCK_BODY)
  const scope = scopeOf(req, target)
  const lockResponse = (entry: ScratchEntry, status: number, headers: Record<string, string>) =>
    xmlResponse(status, lockBody(scratchLocks(req, entry, target.href)), headers)
  if (body === null) {
    const header = req.request.headers.get('if')
    const tokens =
      header === null
        ? []
        : parseIf(header).flatMap((l) => l.conditions.flatMap((c) => ('token' in c && !c.not ? [c.token] : [])))
    if (tokens.length !== 1) throw new DavError(400)
    const entry = visibleEntry(target)
    const held = entry.lock
    if (held === null || held.token !== tokens[0]) throw new DavError(412, D('lock-token-matches-request-uri'))
    allow(target, WRITE_CONTENT)
    const lock = { ...held, expiresAt: req.now + timeoutOf(req) * 1000 }
    req.scratch.lock(scope, target.path, lock, req.now)
    return lockResponse({ ...entry, lock }, 200, {})
  }
  const info = parseLockInfo(body)
  const depth = parseDepth(req.request.headers.get('depth'))
  if (depth === '1') throw new DavError(400)
  if (req.url.pathname.endsWith('/') && target.entry?.directory !== true) throw new DavError(405)
  checkPath(target.path)
  const created = target.entry === null
  allow(target, created ? BIND : WRITE_CONTENT)
  if (created) {
    requireContainer(req, target)
    req.scratch.put(scope, target.path, { directory: false }, req.now)
  }
  const lock = {
    token: `urn:uuid:${randomUUID()}`,
    principal: req.principal.id,
    owner: info.owner,
    infinite: (created || target.entry?.directory === true) && depth !== '0',
    expiresAt: req.now + timeoutOf(req) * 1000,
  }
  req.scratch.lock(scope, target.path, lock, req.now)
  const entry = req.scratch.find(scope, target.path, req.now) as ScratchEntry
  return lockResponse(entry, created ? 201 : 200, { 'lock-token': `<${lock.token}>` })
}

export async function scratchUnlock(req: FilesRequest, target: ScratchTarget): Promise<Response> {
  const token = lockTokenOf(req.request.headers.get('lock-token'))
  if (token === null || token === '') throw new DavError(400)
  if (!canSee(target) || target.entry?.lock?.token !== token)
    throw new DavError(409, D('lock-token-matches-request-uri'))
  allow(target, WRITE_CONTENT)
  req.scratch.lock(scopeOf(req, target), target.path, null, req.now)
  return new Response(null, { status: 204 })
}

/** PROPPATCH: the Windows properties are accepted and dropped; scratch entries keep no properties. */
export async function scratchProppatch(req: FilesRequest, target: ScratchTarget): Promise<Response> {
  const body = await xmlBody(req.request, MAX_FILES_XML_BODY)
  if (body?.name !== D('propertyupdate')) throw new DavError(400)
  const changes = instructions(body)
  visibleEntry(target)
  allow(target, WRITE_PROPERTIES)
  const plan = planPropPatch(changes, req.now)
  return multistatus([propstatResponse(target.href, grouped(plan.results))])
}

export type ScratchMethod = (req: FilesRequest, target: ScratchTarget) => Promise<Response>

/** Every method of the mount; PROPFIND and REPORT are the shared ones, which read scratch targets. */
export const SCRATCH_METHODS: Readonly<Record<string, ScratchMethod>> = {
  PROPFIND: propfind,
  REPORT: syncCollection,
  GET: (req, target) => scratchGet(req, target, false),
  HEAD: (req, target) => scratchGet(req, target, true),
  PUT: scratchPut,
  MKCOL: scratchMkcol,
  DELETE: scratchRemove,
  COPY: (req, target) => scratchCopyMove(req, target, false),
  MOVE: (req, target) => scratchCopyMove(req, target, true),
  LOCK: scratchLock,
  UNLOCK: scratchUnlock,
  PROPPATCH: scratchProppatch,
}
