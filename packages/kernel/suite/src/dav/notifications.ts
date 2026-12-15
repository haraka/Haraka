import { createHash } from 'node:crypto'
import type { CollectionId } from '#groupware'
import type { ShareEvent } from '#store'
import { CAL, CS, D, DavError, multistatus, propstatResponse } from './http.ts'
import { type DavPath, davHref, parseSyncToken, syncTokenUri } from './paths.ts'
import { propRequestIn, type PropRequest } from './props.ts'
import type { DavRequest } from './resource.ts'
import { accessOf } from './sharing.ts'
import { child, serializeXml, textOf, type XmlElement, x } from './xml.ts'

/**
 * CalendarServer's notification collection (caldav-sharing), filled from the user's ShareEvents
 * (docs/reference/sharing.md §3): each share of a calendar or address book with the user, and each revocation, is
 * a `CS:invite-notification`. Sharing is instant, so a new share reads as accepted and a revocation as deleted.
 * DELETE dismisses one. `/dav/calendars/<account>/notification/` is reserved in the user's own calendar home.
 */

export const NOTIFICATIONS = 'notification'

/** The notification collection or one of its members, in the user's own calendar home; null for any other path. */
export function notificationPath(req: DavRequest, path: DavPath): { readonly name: string | null } | null {
  if (path.type === 'collection' && path.kind === 'calendar' && path.name === NOTIFICATIONS)
    return path.account === req.principal.account ? { name: null } : null
  if (path.type === 'object' && path.kind === 'calendar' && path.collection === NOTIFICATIONS)
    return path.account === req.principal.account ? { name: path.name } : null
  return null
}

const NOTIFICATION_TYPE = 'text/xml; charset=utf-8'
const stamp = (t: number) => new Date(t).toISOString().replace(/[-:]|\.\d{3}/g, '')

interface Notice {
  readonly event: ShareEvent
  readonly name: string
  readonly body: string
  readonly etag: string
}

async function notices(req: DavRequest): Promise<Notice[]> {
  const events = await req.sharing.shareEvents(await req.actor(), req.signal)
  const out: Notice[] = []
  for (const e of events) {
    if (e.kind === 'mailbox') continue
    const home = e.kind === 'calendar' ? 'calendar' : 'addressbook'
    const owner = await req.principalOf(e.account)
    // CalendarServer writes the host URL without its trailing slash
    const host = davHref({ type: 'collection', kind: home, account: e.account, name: e.name }).replace(/\/$/, '')
    // a ShareEvent changes access: one side has rights
    const rights = (e.newRights ?? e.oldRights) as string
    // the calendar as the user sees it now, when it still may: its display name and components
    const shared = await req
      .store(e.account)
      .then((v) => v.collection(e.object as CollectionId, req.signal))
      .catch(() => null)
    const body = serializeXml(
      x(
        CS('notification'),
        {},
        x(CS('dtstamp'), {}, stamp(e.at)),
        x(
          CS('invite-notification'),
          { 'shared-type': e.kind === 'calendar' ? 'calendar' : 'addressbook' },
          x(CS('uid'), {}, e.id),
          x(D('href'), {}, `mailto:${req.principal.emails[0] ?? req.principal.name}`),
          x(CS(e.newRights ? 'invite-accepted' : 'invite-deleted')),
          x(CS('access'), {}, x(CS(accessOf(rights) === 'read-write' ? 'read-write' : 'read'))),
          x(CS('hosturl'), {}, x(D('href'), {}, host)),
          x(
            CS('organizer'),
            {},
            x(D('href'), {}, davHref({ type: 'principal', account: e.account })),
            x(CS('common-name'), {}, owner?.displayName ?? e.changedBy.name),
          ),
          x(CS('summary'), {}, shared?.displayName ?? e.name),
          shared?.kind === 'calendar' &&
            x(
              CAL('supported-calendar-component-set'),
              {},
              shared.components.map((name) => x(CAL('comp'), { name })),
            ),
        ),
      ),
    )
    out.push({
      event: e,
      name: `${e.id}.xml`,
      body,
      etag: createHash('sha256').update(body).digest('base64url').slice(0, 22),
    })
  }
  return out
}

/** A digest of the notices: the collection's sync token and ctag. */
const tokenOf = (list: readonly Notice[]) =>
  createHash('sha256')
    .update(list.map((n) => n.etag).join())
    .digest()
    .readBigUInt64BE() >> 1n

function properties(
  req: DavRequest,
  href: string,
  notice: Notice | null,
  list: readonly Notice[],
  pr: PropRequest,
): XmlElement {
  const value = (name: string): XmlElement | null => {
    switch (name) {
      case D('resourcetype'):
        return x(name, {}, notice ? [] : [x(D('collection')), x(CS('notification'))])
      case D('displayname'):
        return notice ? null : x(name, {}, 'Notifications')
      case D('getetag'):
        return notice ? x(name, {}, `"${notice.etag}"`) : null
      case D('getcontenttype'):
        return notice ? x(name, {}, NOTIFICATION_TYPE) : null
      case CS('getctag'):
      case D('sync-token'):
        return notice ? null : x(name, {}, syncTokenUri(tokenOf(list)))
      case CS('notificationtype'):
        return notice
          ? x(
              name,
              {},
              x(CS('invite-notification'), {
                'shared-type': notice.event.kind === 'calendar' ? 'calendar' : 'addressbook',
              }),
            )
          : null
      case D('owner'):
        return x(name, {}, x(D('href'), {}, davHref({ type: 'principal', account: req.principal.account })))
      case D('current-user-privilege-set'):
        return x(
          name,
          {},
          ['read', 'read-current-user-privilege-set', ...(notice ? [] : ['unbind'])].map((p) =>
            x(D('privilege'), {}, x(D(p))),
          ),
        )
      default:
        return null
    }
  }
  const names =
    pr.type === 'prop'
      ? pr.props.map((p) => p.name)
      : [D('resourcetype'), D('displayname'), D('getetag'), D('getcontenttype')]
  const found: XmlElement[] = []
  const missing: XmlElement[] = []
  for (const name of names) {
    const v = value(name)
    if (v) found.push(v)
    else if (pr.type === 'prop') missing.push(x(name))
  }
  return propstatResponse(href, [
    { status: 200, props: found },
    { status: 404, props: missing },
  ])
}

/** PROPFIND, GET, DELETE and sync-collection on the notification collection; every other method is 403. */
export async function notificationRequest(
  req: DavRequest,
  path: Extract<DavPath, { type: 'collection' | 'object' }>,
  name: string | null,
  body: XmlElement | null,
): Promise<Response> {
  const list = await notices(req)
  const collection = davHref({ type: 'collection', kind: 'calendar', account: path.account, name: NOTIFICATIONS })
  const method = req.request.method
  if (!['GET', 'HEAD', 'DELETE', 'PROPFIND', 'REPORT'].includes(method)) throw new DavError(403)
  const notice = name === null ? null : list.find((n) => n.name === name)
  if (name !== null && !notice) throw new DavError(404)
  if ((method === 'GET' || method === 'HEAD') && notice)
    return new Response(method === 'HEAD' ? null : notice.body, {
      status: 200,
      headers: { 'content-type': NOTIFICATION_TYPE, etag: `"${notice.etag}"` },
    })
  if (method === 'DELETE' && notice) {
    await req.sharing.dismissShareEvents(await req.actor(), [notice.event.id], req.signal)
    return new Response(null, { status: 204 })
  }
  if (method === 'PROPFIND') {
    const pr = (body && propRequestIn(body)) ?? { type: 'allprop' as const, include: [] }
    const responses = [
      properties(
        req,
        notice ? `${collection}${encodeURIComponent(notice.name)}` : collection,
        notice ?? null,
        list,
        pr,
      ),
    ]
    if (!notice && req.request.headers.get('depth') === '1')
      for (const n of list) responses.push(properties(req, `${collection}${encodeURIComponent(n.name)}`, n, list, pr))
    return multistatus(responses)
  }
  if (method === 'REPORT' && !notice && body?.name === D('sync-collection')) {
    const token = textOf(child(body, D('sync-token')) ?? x(D('sync-token'))).trim()
    const current = tokenOf(list)
    if (token !== '' && parseSyncToken(token) !== current) throw new DavError(403, D('valid-sync-token'))
    const pr = propRequestIn(body) ?? { type: 'prop' as const, props: [x(D('getetag'))] }
    const responses =
      token === '' ? list.map((n) => properties(req, `${collection}${encodeURIComponent(n.name)}`, n, list, pr)) : []
    return multistatus(responses, x(D('sync-token'), {}, syncTokenUri(current)))
  }
  throw new DavError(403)
}
