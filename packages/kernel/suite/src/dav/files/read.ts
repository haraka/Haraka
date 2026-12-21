import type { AccountId } from 'haraka/core'
import {
  downloadHeaders,
  evaluateConditions,
  fileEtag,
  httpDate,
  ifRangeAllows,
  parseRange,
  rangeHeaders,
  SHARED_WITH_ME_NAME,
} from '#files'
import { propfindRequest, xmlBody } from '../common.ts'
import { D, DavError, multistatus, parseDepth, propstatResponse, statusResponse } from '../http.ts'
import type { PropRequest } from '../props.ts'
import { needPrivileges } from '../resource.ts'
import { x } from '../xml.ts'
import { filesHref, memberHref } from './paths.ts'
import { filePrivileges } from './privileges.ts'
import { type PropSubject, propstatsOf } from './props.ts'
import type { FilesRequest, Target } from './resolve.ts'
import { lockViews, nodeSubject, quotaContext, READ, virtualSubject, wantsLocks } from './subject.ts'

/** PROPFIND, PROPPATCH and LOCK bodies: a few hundred bytes from any client (WEBDAV.md §4.0 rule 6). */
export const MAX_FILES_XML_BODY = 64 * 1024

const FOLDER_TEXT = 'This is a WebDAV folder.\n'
const PAGE = 500

/** A listed resource and the account whose quota it reports. */
interface Member {
  readonly subject: PropSubject
  readonly account: AccountId | null
}

/** Every account root the user may open: its own first, then shared accounts (A21, A22). */
async function accountRoots(req: FilesRequest): Promise<readonly Member[]> {
  const out: Member[] = []
  for (const a of await req.sharing.accounts(await req.actor(), req.signal)) {
    const own = a.account === req.principal.account
    if (!own && !a.kinds.includes('files')) continue
    const view = await req.view(a.account).catch(() => null)
    const root = await view?.root(req.signal).catch(() => null)
    if (!root) continue
    const name = own ? 'Files' : (a.owner.displayName ?? a.owner.name)
    out.push({ subject: nodeSubject(root, filesHref(a.account, [], true), [], name), account: a.account })
  }
  return out
}

/** The members of a collection target; pages are read as the sequence is consumed, so the cap stops the walk. */
async function* membersOf(req: FilesRequest, target: Target, pr: PropRequest): AsyncGenerator<Member> {
  if (target.type === 'root') yield* await accountRoots(req)
  else if (target.type === 'shared') {
    for (const m of await req.mounts()) {
      const [node] = await (await req.view(m.account)).get([m.node], req.signal)
      if (node)
        yield { subject: nodeSubject(node, memberHref(target.href, m.name, true), [], m.name), account: m.account }
    }
  } else if (target.type === 'node' && target.node.type === 'directory') {
    const { space, node } = target
    const locking = wantsLocks(pr)
    const inherited = locking ? (await space.view.locksOn(node.id, req.signal)).filter((l) => l.infinite) : []
    for (let after: string | undefined; ; ) {
      const page = await space.view.list(node.id, { limit: PAGE, ...(after !== undefined && { after }) }, req.signal)
      const rooted = locking
        ? await space.view.locksRootedAt(
            page.items.map((n) => n.id),
            req.signal,
          )
        : []
      for (const n of page.items) {
        const locks = await lockViews(req, space, [...inherited, ...rooted.filter((l) => l.node === n.id)])
        yield {
          subject: nodeSubject(n, memberHref(target.href, n.name, n.type === 'directory'), locks),
          account: space.account,
        }
      }
      if (page.next === null) break
      after = page.next
    }
    if (node.parent === null && space.mount === null && space.account === req.principal.account)
      yield {
        subject: virtualSubject(memberHref(target.href, SHARED_WITH_ME_NAME, true), SHARED_WITH_ME_NAME),
        account: null,
      }
  }
}

/** The subject of a located target; null when nothing is there. */
async function subjectOf(req: FilesRequest, target: Target): Promise<Member | null> {
  switch (target.type) {
    case 'root':
      return { subject: virtualSubject(target.href, 'Files'), account: null }
    case 'shared':
      return { subject: virtualSubject(target.href, SHARED_WITH_ME_NAME), account: null }
    case 'node': {
      const { space, node } = target
      const locks = await lockViews(req, space, await space.view.locksOn(node.id, req.signal))
      const name = space.mount !== null && node.id === space.rootId ? space.mount.name : undefined
      return { subject: nodeSubject(node, target.href, locks, name), account: space.account }
    }
    default:
      return null
  }
}

export async function propfind(req: FilesRequest, target: Target): Promise<Response> {
  const collection = target.type !== 'node' || target.node.type === 'directory'
  const depth = parseDepth(req.request.headers.get('depth'))
  if (collection && (depth === null || depth === 'infinity') && target.type !== 'missing' && target.type !== 'ghost')
    throw new DavError(403, D('propfind-finite-depth'))
  const pr = propfindRequest(await xmlBody(req.request, MAX_FILES_XML_BODY))
  const self = await subjectOf(req, target)
  if (self === null) throw new DavError(404)
  const contexts = quotaContext(req)
  const context = async (account: AccountId | null) =>
    account === null ? { quota: async () => null } : contexts(await req.view(account))
  const responses = [
    propstatResponse(self.subject.href, await propstatsOf(self.subject, await context(self.account), pr)),
  ]
  if (depth === '1' && collection) {
    let count = 0
    for await (const m of membersOf(req, target, pr)) {
      if (count++ === req.config.files.max_propfind_members) {
        responses.push(statusResponse(self.subject.href, 507, x(D('number-of-matches-within-limits'))))
        break
      }
      responses.push(propstatResponse(m.subject.href, await propstatsOf(m.subject, await context(m.account), pr)))
    }
  }
  return multistatus(responses)
}

/** `sha-256=:<base64>:` when the blob id is the SHA-256 hex of the bytes (RFC 9530). */
const reprDigest = (blob: string | null): Record<string, string> =>
  blob !== null && blob.length === 64 && [...blob].every((c) => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))
    ? { 'repr-digest': `sha-256=:${Buffer.from(blob, 'hex').toString('base64')}:` }
    : {}

export async function get(req: FilesRequest, target: Target, head: boolean): Promise<Response> {
  const folder =
    target.type === 'root' || target.type === 'shared' || (target.type === 'node' && target.node.type === 'directory')
  if (folder)
    return new Response(head ? null : FOLDER_TEXT, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(FOLDER_TEXT.length) },
    })
  if (target.type !== 'node') throw new DavError(404)
  const { node, space } = target
  if (!filePrivileges(node.myRights).has(READ)) throw needPrivileges(target.href, READ)
  const etag = fileEtag(node)
  const current = { etag, modified: node.modified }
  const h = req.request.headers
  const conditional = evaluateConditions(
    req.request.method,
    {
      ifMatch: h.get('if-match'),
      ifNoneMatch: h.get('if-none-match'),
      ifModifiedSince: h.get('if-modified-since'),
      ifUnmodifiedSince: h.get('if-unmodified-since'),
    },
    current,
  )
  if (conditional === 'precondition-failed') throw new DavError(412)
  const validators = downloadHeaders({ name: node.name, mediaType: node.mediaType, etag, modified: node.modified })
  if (conditional === 'not-modified')
    return new Response(null, {
      status: 304,
      headers: {
        etag: validators.etag as string,
        'last-modified': httpDate(node.modified),
        'cache-control': 'private, no-cache',
      },
    })
  const outcome = ifRangeAllows(h.get('if-range'), current)
    ? parseRange(h.get('range'), node.size)
    : ({ kind: 'full' } as const)
  const headers = { ...validators, ...reprDigest(node.blob), ...rangeHeaders(outcome, node.size) }
  if (outcome.kind === 'unsatisfiable') throw new DavError(416, null, rangeHeaders(outcome, node.size))
  const status = outcome.kind === 'partial' ? 206 : 200
  if (head) return new Response(null, { status, headers })
  const range = outcome.kind === 'partial' ? outcome.range : undefined
  const opened = await space.view.read(node.id, range, req.signal)
  return new Response(opened.stream, { status, headers })
}
