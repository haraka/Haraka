import type { AccountId } from 'haraka/core'
import type { Collection, CollectionKind, ObjectFields, StoredObject } from '#groupware'
import type { VisibleCollection } from '#store'
import { checkCalendarData } from './calendar-data.ts'
import { CAL, CARD, D, DavError, multistatus, propstatResponse, statusResponse } from './http.ts'
import { type DavPath, parseDavPath } from './paths.ts'
import { fieldsFor, type PropRequest, propRequestIn, propRequestOf, propstats } from './props.ts'
import { type DavRequest, memberResource, type Resource, resolve } from './resource.ts'
import { checkAddressData } from './vcard.ts'
import { elements, textOf, type XmlElement } from './xml.ts'

const READ = '{DAV:}read' as const

/** A report's properties, with every address-data and calendar-data checked before any object is read. */
export function reportProps(body: XmlElement): { request: PropRequest; fields: ObjectFields } {
  const request = propRequestIn(body) ?? propRequestOf(undefined)
  if (request.type === 'prop')
    for (const el of request.props) {
      if (el.name === CARD('address-data')) checkAddressData(el)
      if (el.name === CAL('calendar-data')) checkCalendarData(el)
    }
  return { request, fields: fieldsFor(request) }
}

/**
 * Where a report looks: one collection (or one object of it), or every collection of a home — CalendarServer-style
 * clients query and multiget across the home.
 */
export interface ReportScope {
  readonly kind: CollectionKind
  /** The account whose data it reads: a mount's owner. */
  readonly account: AccountId
  /** The request-URI's account: member hrefs are built under it. */
  readonly home: AccountId
  /** The collection segment of the request-URI; null for the whole home. */
  readonly collection: string | null
  /** The one object a request-URI names. */
  readonly only: string | null
}

export function scopeOf(r: Resource): ReportScope {
  const p = r.path as Extract<DavPath, { type: 'home' | 'collection' | 'object' }>
  const base = { kind: p.kind, account: r.account as AccountId, home: p.account }
  if (p.type === 'home') return { ...base, collection: null, only: null }
  if (p.type === 'collection') return { ...base, collection: p.name, only: null }
  return { ...base, collection: p.collection, only: p.name }
}

/** The collections a report reads: the one named, or the home's readable ones (the scheduling inbox only when named). */
export async function scopeCollections(
  req: DavRequest,
  r: Resource,
  scope: ReportScope,
): Promise<readonly Collection[]> {
  if (scope.collection !== null) return [r.collection as Collection]
  const store = await req.store(scope.account)
  return (await store.collections(scope.kind, req.signal)).filter(
    (c) => c.role !== 'inbox' && (r.rights === null || c.myRights.includes('r')),
  )
}

/** A member resource of a report's results. */
export function objectResource(r: Resource, scope: ReportScope, collection: Collection, o: StoredObject): Resource {
  const path: DavPath = {
    type: 'object',
    kind: scope.kind,
    account: scope.home,
    collection: scope.collection ?? collection.name,
    name: o.name,
  }
  return memberResource(r, path, collection as VisibleCollection, o)
}

/** RFC 6352 §8.7 addressbook-multiget and RFC 4791 §7.9 calendar-multiget: the named objects, in request order. */
export async function multiget(req: DavRequest, r: Resource, body: XmlElement): Promise<Response> {
  const scope = scopeOf(r)
  const pr = reportProps(body)
  const wanted: [string, { collection: string; name: string } | null][] = []
  const hrefs = elements(body, D('href'))
  // each href may name another collection to resolve
  if (hrefs.length > req.config.limits.max_results) throw new DavError(507, D('number-of-matches-within-limits'))
  for (const el of hrefs) {
    const raw = textOf(el).trim()
    let pathname: string
    try {
      pathname = new URL(raw, req.url).pathname
    } catch {
      throw new DavError(400)
    }
    const t = parseDavPath(pathname)
    const inScope =
      t?.type === 'object' &&
      t.kind === scope.kind &&
      t.account === scope.home &&
      (scope.collection === null || t.collection === scope.collection) &&
      (scope.only === null || t.name === scope.only)
    wanted.push([raw, inScope ? { collection: t.collection, name: t.name } : null])
  }
  const found = new Map<string, { collection: Resource; object: StoredObject } | 403>()
  const byCollection = Map.groupBy(
    wanted.flatMap(([, w]) => (w === null ? [] : [w])),
    (w) => w.collection,
  )
  for (const [name, items] of byCollection) {
    // each collection as the user sees it: a mount, another's, or one it may not read
    const c = await resolve(req, { type: 'collection', kind: scope.kind, account: scope.home, name }).catch(
      (err: unknown) => {
        if (err instanceof DavError && err.status === 404) return null
        throw err
      },
    )
    if (c?.collection == null) continue
    if (!c.privileges.has(READ)) {
      for (const i of items) found.set(`${name}/${i.name}`, 403)
      continue
    }
    const store = await req.store(c.account as AccountId)
    for await (const page of store.get(
      c.collection.id,
      items.map((i) => i.name),
      pr.fields,
      req.signal,
    ))
      for (const o of page) found.set(`${name}/${o.name}`, { collection: c, object: o })
  }
  const responses: XmlElement[] = []
  for (const [href, w] of wanted) {
    const hit = w === null ? undefined : found.get(`${w.collection}/${w.name}`)
    if (hit === undefined || hit === 403) responses.push(statusResponse(href, hit ?? 404))
    else {
      const path = parseDavPath(new URL(href, req.url).pathname) as DavPath
      const m = memberResource(hit.collection, path, hit.collection.collection, hit.object)
      responses.push(propstatResponse(href, await propstats(m, req, pr.request)))
    }
  }
  return multistatus(responses)
}
