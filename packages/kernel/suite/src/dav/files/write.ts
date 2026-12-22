import {
  type ApplyResult,
  type FileNode,
  type CopyOp,
  type FileOp,
  fileEtag,
  FilesError,
  type FileNodeId,
  foldName,
  isTransientName,
  type OpResult,
  type PutResult,
  quoteEtag,
} from '#files'
import { grouped, instructions, overwriteOf, xmlBody } from '../common.ts'
import { D, DavError, multistatus, parseDepth, propstatResponse, readBody, statusResponse } from '../http.ts'
import type { DavPrivilege } from '../privileges.ts'
import { needPrivileges } from '../resource.ts'
import { fromFilesError, H } from './errors.ts'
import { mediaTypeOf, preconditionOf, reprDigestOf, requestedMtime } from './headers.ts'
import { mapped, errorContext, storeOptions, type Failure } from './ops.ts'
import { parseDestination, parseFilesPath } from './paths.ts'
import { filePrivileges } from './privileges.ts'
import { onlyWin32, planPropPatch } from './props.ts'
import { MAX_FILES_XML_BODY } from './read.ts'
import { type FilesRequest, locate, type Space, type Target } from './resolve.ts'
import { BIND, READ, UNBIND, WRITE_CONTENT, WRITE_PROPERTIES } from './subject.ts'

const WRITE_ALLOW = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK'

/** The first of a batch's results, or its error. */
function only(result: OpResult): Extract<OpResult, { ok: true }> {
  if (!result.ok) throw result.error
  return result
}

const first = (applied: ApplyResult) => only(applied.results[0] as OpResult)

function require(href: string, rights: string, privilege: DavPrivilege): void {
  if (!filePrivileges(rights).has(privilege)) throw needPrivileges(href, privilege)
}

/** What a request below `Shared with me` that names no mount may say: the mount itself is not creatable. */
function virtualRefusal(target: Target): DavError | null {
  switch (target.type) {
    case 'root':
    case 'shared':
      return new DavError(405, null, { allow: 'OPTIONS, PROPFIND, GET, HEAD' })
    case 'ghost':
      return new DavError(target.depth === 1 ? 403 : 409)
    default:
      return null
  }
}

export async function put(req: FilesRequest, target: Target): Promise<Response> {
  const refusal = virtualRefusal(target)
  if (refusal) throw refusal
  const h = req.request.headers
  if (req.url.pathname.endsWith('/')) throw new DavError(405, null, { allow: WRITE_ALLOW })
  if (target.type === 'node' && target.node.type === 'directory') throw new DavError(405, null, { allow: WRITE_ALLOW })
  if (target.type === 'missing' && target.parent === null) throw new DavError(409)
  if (target.type !== 'node' && target.type !== 'missing') throw new DavError(404)
  if (h.has('content-range')) throw new DavError(400)
  const encoding = h.get('content-encoding')?.trim().toLowerCase()
  if (encoding !== undefined && encoding !== 'identity') throw new DavError(415)
  const mediaType = mediaTypeOf(req.request)
  const sha256 = reprDigestOf(req.request)
  const modified = requestedMtime(h.get('x-oc-mtime'), req.now)
  const { space } = target
  const existing = target.type === 'node' ? target.node : null
  if (existing) require(target.href, existing.myRights, WRITE_CONTENT)
  else require(target.href, (target as { parent: { myRights: string } }).parent.myRights, BIND)
  const precondition = preconditionOf(req.request, existing && { etag: fileEtag(existing) })
  const length = Number(h.get('content-length') ?? Number.NaN)
  const where =
    target.type === 'node'
      ? { id: target.node.id }
      : { parent: (target.parent as { id: FileNodeId }).id, name: target.name }
  const body = req.request.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() })
  const failure: Failure = {
    denied: { href: target.href, privilege: existing ? WRITE_CONTENT : BIND },
    exists: 412,
  }
  const result: PutResult = await req.transfer(() =>
    mapped(req, space, failure, () =>
      space.view.put(where, body, {
        ...(mediaType !== undefined && { mediaType }),
        ...(Number.isSafeInteger(length) && { size: length }),
        if: precondition,
        lockTokens: req.tokens,
        origin: req.origin,
        ...(modified !== null && { modified }),
        ...(sha256 !== null && { sha256 }),
        signal: req.signal,
      }),
    ),
  )
  return new Response(null, {
    status: result.created ? 201 : 204,
    headers: { etag: quoteEtag(fileEtag(result.node)), ...(modified !== null && { 'x-oc-mtime': 'accepted' }) },
  })
}

export async function mkcol(req: FilesRequest, target: Target): Promise<Response> {
  const refusal = virtualRefusal(target)
  if (refusal) throw refusal
  if (target.type === 'node') throw new DavError(405, null, { allow: WRITE_ALLOW })
  if (target.type !== 'missing') throw new DavError(404)
  if (target.parent === null) throw new DavError(409)
  await readBody(req.request, 0, () => new DavError(415))
  require(target.href, target.parent.myRights, BIND)
  await mapped(req, target.space, { denied: { href: target.href, privilege: BIND }, exists: 405 }, () =>
    target.space.view.mkdir((target.parent as { id: FileNodeId }).id, target.name, storeOptions(req)),
  )
  return new Response(null, { status: 201 })
}

/** Names that are destroyed rather than trashed: OS and Office debris. */
async function trashable(req: FilesRequest, space: Space, id: FileNodeId, name: string): Promise<boolean> {
  if (isTransientName(name)) return false
  const chain = await space.view.ancestors(id, req.signal)
  return !chain.some((n) => n.role === 'trash')
}

export async function remove(req: FilesRequest, target: Target): Promise<Response> {
  if (target.type === 'root' || target.type === 'shared') throw new DavError(403)
  if (target.type !== 'node') throw new DavError(404)
  const { space, node } = target
  const failure: Failure = { denied: { href: target.href, privilege: UNBIND } }
  if (space.mount !== null && node.id === space.rootId) {
    await mapped(req, space, failure, () => space.view.setSubscribed(node.id, false, req.signal))
    return new Response(null, { status: 204 })
  }
  if (node.parent === null || node.role !== null) throw new DavError(403)
  const depth = parseDepth(req.request.headers.get('depth'))
  if (node.type === 'directory' && depth !== null && depth !== 'infinity') throw new DavError(400)
  const precondition = preconditionOf(req.request, node.type === 'file' ? { etag: fileEtag(node) } : null)
  require(target.href, node.myRights, UNBIND)
  try {
    if (await trashable(req, space, node.id, node.name))
      only((await space.view.trash([node.id], storeOptions(req)))[0] as OpResult)
    else
      first(
        await space.view.apply([{ op: 'destroy', id: node.id, recursive: true, if: precondition }], storeOptions(req)),
      )
  } catch (err) {
    const blocker = err instanceof FilesError ? err.blocked : null
    const context = errorContext(req, space, failure)
    const mapped = await fromFilesError(err, context)
    // a lock of the folder above is the whole request's 423; only a blocker inside the subtree is a 207 (RFC 4918 §9.6.1)
    const inside =
      blocker !== null &&
      blocker !== node.id &&
      (await space.view.ancestors(blocker, req.signal).catch(() => [])).some((n) => n.id === node.id)
    if (!inside || (mapped.status !== 423 && mapped.status !== 403)) throw mapped
    return multistatus([
      statusResponse(await context.hrefOf(blocker as FileNodeId), mapped.status, mapped.condition ?? undefined),
    ])
  }
  return new Response(null, { status: 204 })
}

/** PROPPATCH: the Windows times are stored; nothing else can be set (no dead properties in v1). */
export async function proppatch(req: FilesRequest, target: Target): Promise<Response> {
  if (target.type === 'root' || target.type === 'shared') throw new DavError(403)
  if (target.type !== 'node') throw new DavError(404)
  const body = await xmlBody(req.request, MAX_FILES_XML_BODY)
  if (body?.name !== D('propertyupdate')) throw new DavError(400)
  const changes = instructions(body)
  const { space, node } = target
  require(target.href, node.myRights, WRITE_PROPERTIES)
  const windowsOnly = onlyWin32(changes)
  const covering = await space.view.locksOn(node.id, req.signal)
  // Office sends its Windows timestamps without the lock token it holds (WEBDAV.md §4.3)
  const own = covering.filter((l) => l.principal === req.principal.id).map((l) => l.token)
  const tokens = windowsOnly ? [...req.tokens, ...own] : req.tokens
  const blocking = covering.find((l) => !tokens.includes(l.token) || l.principal !== req.principal.id)
  const failure: Failure = { denied: { href: target.href, privilege: WRITE_PROPERTIES } }
  if (blocking)
    throw await fromFilesError(
      new FilesError('FILES_LOCKED', 'locked', { lock: blocking }),
      errorContext(req, space, failure),
    )
  const plan = planPropPatch(changes, req.now)
  if (plan.ok && Object.keys(plan.times).length > 0)
    await mapped(req, space, failure, async () =>
      first(
        await space.view.apply(
          [{ op: 'update', id: node.id, patch: { times: plan.times } }],
          storeOptions(req, { lockTokens: tokens }),
        ),
      ),
    )
  return multistatus([propstatResponse(target.href, grouped(plan.results))])
}

/** COPY and MOVE (RFC 4918 §9.8, §9.9). */
/** True when `path` lies below `ancestor`, or is it: a folder cannot be copied or moved into itself. */
function inside(
  ancestor: { account: string; segments: readonly string[] },
  path: { account: string; segments: readonly string[] },
): boolean {
  return (
    ancestor.account === path.account &&
    path.segments.length >= ancestor.segments.length &&
    ancestor.segments.every((s, i) => foldName(s) === foldName(path.segments[i] as string))
  )
}

export async function copyMove(req: FilesRequest, source: Target, move: boolean): Promise<Response> {
  if (source.type === 'root' || source.type === 'shared') throw new DavError(403)
  if (source.type !== 'node') throw new DavError(404)
  const { node, space } = source
  const h = req.request.headers
  const destination = h.get('destination')
  if (destination === null) throw new DavError(400)
  const parsed = parseDestination(destination, req.url)
  const overwrite = overwriteOf(req.request)
  const depth = parseDepth(h.get('depth'))
  if (move ? depth !== null && depth !== 'infinity' : depth === '1') throw new DavError(400)
  const recursive = depth !== '0'
  const target = await locate(req, parsed.path, parsed.pathname, parsed.slash)
  const name = parsed.path.type === 'account' ? (parsed.path.segments.at(-1) ?? null) : null
  if (target.type === 'ghost') throw new DavError(target.depth === 1 ? 403 : 409)
  if (target.type === 'scratch') throw new DavError(403, H('scratch-name'))
  if (name === null || target.type === 'root' || target.type === 'shared') throw new DavError(403)
  require(source.href, node.myRights, READ)
  const sourceIsRoot = node.parent === null || (space.mount !== null && node.id === space.rootId)
  if (move && (sourceIsRoot || node.role !== null)) throw new DavError(403)
  preconditionOf(req.request, node.type === 'file' ? { etag: fileEtag(node) } : null)
  const here = parseFilesPath(req.url.pathname)?.path
  if (
    node.type === 'directory' &&
    here?.type === 'account' &&
    parsed.path.type === 'account' &&
    inside(here, parsed.path)
  )
    throw new DavError(403)
  const destParent = target.type === 'node' ? target.node.parent : (target.parent?.id ?? null)
  if (destParent === null) throw new DavError(target.type === 'node' ? 403 : 409)
  if (target.type === 'node' && target.space.mount !== null && target.node.id === target.space.rootId)
    throw new DavError(403)
  const sameNode = target.type === 'node' && target.node.id === node.id && target.space.account === space.account
  const existed = target.type === 'node' && !sameNode
  if (sameNode && (!move || target.node.name === name)) throw new DavError(403)
  if (existed && !overwrite) throw new DavError(412)
  const mtime = requestedMtime(h.get('x-oc-mtime'), req.now)
  const failure: Failure = { denied: { href: target.href, privilege: BIND }, exists: 412 }
  const to = { parent: destParent as FileNodeId, name }
  // the old occupant goes with its subtree, in the same commit (RFC 4918 §9.8.4)
  const opts = storeOptions(req, { onExists: existed && overwrite ? 'replace' : 'fail', removeChildren: true })
  const times = mtime === null ? undefined : { modified: mtime }
  const crossAccount = target.space.account !== space.account
  const result = await mapped(req, target.space, failure, async () => {
    const copyOp: CopyOp = { op: 'copy', id: node.id, ...to, recursive, ...(times && { override: { times } }) }
    if (crossAccount) {
      const applied = first(await target.space.view.copyFrom(space.view, [copyOp], opts))
      if (move) only((await space.view.destroy([node.id], true, storeOptions(req)))[0] as OpResult)
      return applied
    }
    const change: FileOp = move
      ? {
          op: 'update',
          id: node.id,
          patch: { ...to, ...(times && { times }) },
          ...(node.type === 'file' && { if: preconditionOf(req.request, { etag: fileEtag(node) }) }),
        }
      : copyOp
    return first(await space.view.apply([change], opts))
  })
  const node2: FileNode = result.node ?? node
  const location = new URL(parsed.pathname, req.url).href
  const headers: Record<string, string> = {
    ...(node2.type === 'file' && { etag: quoteEtag(fileEtag(node2)) }),
    ...(!existed && { location }),
    ...(mtime !== null && { 'x-oc-mtime': 'accepted' }),
  }
  return new Response(null, { status: existed ? 204 : 201, headers })
}
