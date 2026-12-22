import { type FileLock, FilesError, type VisibleNode } from '#files'
import { xmlBody } from '../common.ts'
import { D, DavError, multistatus, parseDepth, propstatResponse, statusResponse, xmlResponse } from '../http.ts'
import { x } from '../xml.ts'
import { fromFilesError } from './errors.ts'
import { lockTimeout, lockTokenOf } from './headers.ts'
import { parseIf } from './if-header.ts'
import { lockBody, MAX_LOCK_BODY, parseLockInfo } from './lock-xml.ts'
import { errorContext, mapped, storeOptions } from './ops.ts'
import type { FilesRequest, RealTarget, Target } from './resolve.ts'
import { BIND, lockViews, WRITE_CONTENT } from './subject.ts'

const lockResponse = async (
  req: FilesRequest,
  target: Extract<Target, { type: 'node' | 'missing' }>,
  lock: FileLock,
  status: number,
  headers: Record<string, string>,
): Promise<Response> => {
  const views = await lockViews(req, target.space, [lock])
  return xmlResponse(status, lockBody(views), headers)
}

/** Granted lifetime: the client's wish capped at `lock_timeout`; the store may clamp it further. */
const timeoutOf = (req: FilesRequest): number =>
  lockTimeout(req.request.headers.get('timeout'), Math.floor(req.config.files.lock_timeout / 1000))

/** LOCK (RFC 4918 §9.10): exclusive write locks; a body creates one, no body refreshes the token of `If`. */
export async function lock(req: FilesRequest, target: RealTarget): Promise<Response> {
  if (target.type === 'root' || target.type === 'shared') throw new DavError(403)
  if (target.type === 'ghost') throw new DavError(404)
  const body = await xmlBody(req.request, MAX_LOCK_BODY)
  if (body === null) return refresh(req, target)
  const info = parseLockInfo(body)
  const depth = parseDepth(req.request.headers.get('depth'))
  if (depth === '1') throw new DavError(400)
  if (target.type === 'missing' && (target.parent === null || req.url.pathname.endsWith('/')))
    throw new DavError(target.parent === null ? 409 : 405)
  const { space } = target
  const infinite = target.type === 'missing' || target.node.type === 'directory' ? depth !== '0' : false
  const where =
    target.type === 'node' ? { id: target.node.id } : { parent: (target.parent as VisibleNode).id, name: target.name }
  const denied = { href: target.href, privilege: target.type === 'node' ? WRITE_CONTENT : BIND }
  try {
    const { lock: granted, created } = await space.view.lock(
      where,
      {
        principal: req.principal.id,
        ...(info.owner !== null && { owner: info.owner }),
        infinite,
        timeoutSeconds: timeoutOf(req),
      },
      storeOptions(req),
    )
    return await lockResponse(req, target, granted, created ? 201 : 200, { 'lock-token': `<${granted.token}>` })
  } catch (err) {
    if (err instanceof FilesError && err.code === 'FILES_LOCKED') return conflict(req, target, err, infinite)
    throw await fromFilesError(err, errorContext(req, space, { denied }))
  }
}

/**
 * RFC 4918 §9.10.9: a lock on the resource or on an ancestor is 423 `no-conflicting-lock`; locks below an infinite
 * request are a 207 naming the blocker with 423 and the request URL with 424.
 */
async function conflict(
  req: FilesRequest,
  target: Extract<Target, { type: 'node' | 'missing' }>,
  err: FilesError,
  infinite: boolean,
): Promise<Response> {
  const { space } = target
  const context = errorContext(req, space, { denied: { href: target.href, privilege: WRITE_CONTENT } })
  const root = err.lock?.node ?? err.blocked
  const href = root === null ? null : await context.hrefOf(root)
  const covering = target.type === 'node' ? await space.view.locksOn(target.node.id, req.signal) : []
  const below = infinite && root !== null && !covering.some((l) => l.node === root) && target.type === 'node'
  if (!below) throw new DavError(423, x(D('no-conflicting-lock'), {}, href && x(D('href'), {}, href)))
  return multistatus([
    statusResponse(href as string, 423, x(D('lock-token-submitted'), {}, x(D('href'), {}, href as string))),
    propstatResponse(target.href, [{ status: 424, props: [x(D('lockdiscovery'))] }]),
  ])
}

async function refresh(req: FilesRequest, target: Extract<Target, { type: 'node' | 'missing' }>): Promise<Response> {
  const header = req.request.headers.get('if')
  const tokens =
    header === null
      ? []
      : parseIf(header).flatMap((l) => l.conditions.flatMap((c) => ('token' in c && !c.not ? [c.token] : [])))
  if (tokens.length !== 1) throw new DavError(400)
  const token = tokens[0] as string
  const mismatch = new DavError(412, D('lock-token-matches-request-uri'))
  if (target.type !== 'node') throw mismatch
  const covering = await target.space.view.locksOn(target.node.id, req.signal)
  if (!covering.some((l) => l.token === token)) throw mismatch
  const renewed = await mapped(req, target.space, { denied: { href: target.href, privilege: WRITE_CONTENT } }, () =>
    target.space.view.refreshLock(token, req.principal.id, timeoutOf(req), req.signal),
  )
  return lockResponse(req, target, renewed, 200, {})
}

/** UNLOCK (RFC 4918 §9.11). Another user's lock is 403; a token that is unknown here is 409. */
export async function unlock(req: FilesRequest, target: RealTarget): Promise<Response> {
  const token = lockTokenOf(req.request.headers.get('lock-token'))
  if (token === null || token === '') throw new DavError(400)
  const mismatch = new DavError(409, D('lock-token-matches-request-uri'))
  if (target.type !== 'node') throw mismatch
  const found = (await target.space.view.locksOn(target.node.id, req.signal)).find((l) => l.token === token)
  if (found === undefined) throw mismatch
  if (found.principal !== req.principal.id) throw new DavError(403)
  await mapped(req, target.space, { denied: { href: target.href, privilege: WRITE_CONTENT } }, () =>
    target.space.view.unlock(token, req.principal.id, req.signal),
  )
  return new Response(null, { status: 204 })
}
