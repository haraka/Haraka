import { foldName, type VisibleNode } from '#files'
import { child, textOf, x } from '../xml.ts'
import { D, DavError, multistatus, parseDepth, propstatResponse, statusResponse } from '../http.ts'
import { propRequestOf, type PropRequest } from '../props.ts'
import { xmlBody } from '../common.ts'
import { memberHref, parseFilesSyncToken, filesSyncToken } from './paths.ts'
import { propstatsOf } from './props.ts'
import { MAX_FILES_XML_BODY } from './read.ts'
import type { FilesRequest, Target } from './resolve.ts'
import { lockViews, nodeSubject, quotaContext } from './subject.ts'

/**
 * RFC 6578 `sync-collection` of a directory, level 1: its members changed since the token, removed ones as 404. The
 * store's change log is the account's; a member that left the directory is a removal.
 */
export async function syncCollection(req: FilesRequest, target: Target): Promise<Response> {
  if (target.type !== 'node' || target.node.type !== 'directory')
    throw new DavError(target.type === 'node' ? 403 : 404, D('supported-report'))
  const body = await xmlBody(req.request, MAX_FILES_XML_BODY)
  if (body?.name !== D('sync-collection')) throw new DavError(400)
  const depth = parseDepth(req.request.headers.get('depth'))
  if (depth !== null && depth !== '0') throw new DavError(400)
  if (textOf(child(body, D('sync-level')) ?? x(D('sync-level'))).trim() !== '1') throw new DavError(400)
  const tokenText = textOf(child(body, D('sync-token')) ?? x(D('sync-token'))).trim()
  const since = tokenText === '' ? null : parseFilesSyncToken(tokenText)
  if (tokenText !== '' && since === null) throw new DavError(403, D('valid-sync-token'))
  const pr: PropRequest = propRequestOf(child(body, D('prop')))
  const { space, node } = target
  const limit = req.config.limits.max_results
  const contexts = quotaContext(req)(space.view)
  const responses = []
  const member = async (n: VisibleNode) => {
    const locks = await lockViews(req, space, await space.view.locksRootedAt([n.id], req.signal))
    const subject = nodeSubject(n, memberHref(target.href, n.name, n.type === 'directory'), locks)
    return propstatResponse(subject.href, await propstatsOf(subject, contexts, pr))
  }
  let token: bigint
  let truncated = false
  if (since === null) {
    token = await space.view.token(req.signal)
    for (let after: string | undefined; !truncated; ) {
      const page = await space.view.list(node.id, { limit: 500, ...(after !== undefined && { after }) }, req.signal)
      for (const n of page.items) {
        if (responses.length >= limit) {
          truncated = true
          break
        }
        responses.push(await member(n))
      }
      if (page.next === null) break
      after = page.next
    }
  } else {
    const changes = await space.view.changesSince({ dir: node.id }, since, limit, req.signal)
    if (changes.status === 'expired') throw new DavError(403, D('valid-sync-token'))
    token = changes.token
    truncated = changes.more
    const byName = new Map<string, Exclude<(typeof changes.changes)[number], { op: 'acl' }>>()
    for (const c of changes.changes) if (c.op !== 'acl') byName.set(foldName(c.name), c)
    const ids = [...byName.values()].flatMap((c) => (c.op === 'put' ? [c.node] : []))
    const present = new Map((await space.view.get(ids, req.signal)).map((n) => [n.id, n]))
    for (const c of byName.values()) {
      const current = c.op === 'put' ? present.get(c.node) : undefined
      if (current !== undefined && current.parent === node.id && current.name === c.name)
        responses.push(await member(current))
      else responses.push(statusResponse(memberHref(target.href, c.name, c.isDir), 404))
    }
  }
  if (truncated) responses.push(statusResponse(target.href, 507, x(D('number-of-matches-within-limits'))))
  return multistatus(responses, x(D('sync-token'), {}, filesSyncToken(token)))
}
