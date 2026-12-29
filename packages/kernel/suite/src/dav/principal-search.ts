import type { AccountId, Cancellable, TenantId } from 'haraka/core'
import { displayAddress } from 'haraka/idna'
import { CAL, CS, D, DavError, multistatus, propstatResponse, xmlResponse } from './http.ts'
import { mailtoUris, propRequestOf, propstats } from './props.ts'
import { type DavPath, parseDavPath } from './paths.ts'
import { type DavRequest, resolve } from './resource.ts'
import { child, elements, textOf, type XmlElement, x, XML_NS, clark } from './xml.ts'

/**
 * Finding people (RFC 3744 §9.4 principal-property-search, §9.5 principal-search-property-set, and CalendarServer's
 * calendarserver-principal-search): Apple Calendar's delegate and attendee pickers. Only principals with an account in
 * the user's tenant are found, as JMAP Principal/query finds them.
 */

/** A principal a search may find. */
export interface FoundPrincipal {
  readonly account: AccountId
  readonly name: string
  readonly displayName: string
  readonly emails: readonly string[]
}

/** The directory's principals of a tenant whose name or address contains `text`. */
export type PrincipalSearch = (
  tenant: TenantId | null,
  text: string,
  limit: number,
  signal: Cancellable,
) => Promise<readonly FoundPrincipal[]>

/** Search criteria per request: each is a directory scan, and the pickers send one or two. */
export const MAX_SEARCH_CRITERIA = 10

const SEARCHABLE: readonly (readonly [name: string, description: string])[] = [
  [D('displayname'), 'Display name'],
  [CAL('calendar-user-address-set'), 'Calendar user addresses'],
  [CS('email-address-set'), 'Email addresses'],
]

function values(p: FoundPrincipal, name: string): readonly string[] {
  if (name === D('displayname')) return [p.displayName, p.name]
  return p.emails.flatMap((e) => [e, ...mailtoUris(e), displayAddress(e)])
}

const matches = (p: FoundPrincipal, names: readonly string[], text: string) =>
  names.some((n) => values(p, n).some((v) => v.toLowerCase().includes(text.normalize('NFC').toLowerCase())))

/** RFC 3744 §9.5: the properties principal-property-search can match. */
export function principalSearchPropertySet(): Response {
  return xmlResponse(
    200,
    x(
      D('principal-search-property-set'),
      {},
      SEARCHABLE.map(([name, description]) =>
        x(
          D('principal-search-property'),
          {},
          x(D('prop'), {}, x(name)),
          x(D('description'), { [clark(XML_NS, 'lang')]: 'en' }, description),
        ),
      ),
    ),
  )
}

interface Criterion {
  readonly names: readonly string[]
  readonly text: string
}

async function answer(
  req: DavRequest,
  search: PrincipalSearch,
  criteria: readonly Criterion[],
  all: boolean,
  limit: number,
  prop: XmlElement | undefined,
): Promise<Response> {
  if (!criteria.length || criteria.length > MAX_SEARCH_CRITERIA || criteria.some((c) => c.text.trim() === ''))
    throw new DavError(400)
  const tenant = (await req.actor()).tenant
  const found = new Map<AccountId, FoundPrincipal>()
  for (const c of criteria)
    for (const p of await search(tenant, c.text, limit, req.signal)) if (!found.has(p.account)) found.set(p.account, p)
  const hits = [...found.values()]
    .filter((p) => (all ? criteria.every : criteria.some).call(criteria, (c) => matches(p, c.names, c.text)))
    .slice(0, limit)
  const pr = propRequestOf(prop)
  const responses: XmlElement[] = []
  for (const p of hits) {
    const r = await resolve(req, { type: 'principal', account: p.account })
    responses.push(propstatResponse(r.href, await propstats(r, req, pr)))
  }
  return multistatus(responses)
}

/** RFC 3744 §9.4 principal-property-search: `test` anyof or allof (the default) over the property-search elements. */
export function principalPropertySearch(req: DavRequest, search: PrincipalSearch, body: XmlElement) {
  const criteria = elements(body, D('property-search')).map((ps) => ({
    names: elements(child(ps, D('prop')) ?? x(D('prop'))).map((e) => e.name),
    text: textOf(child(ps, D('match')) ?? x(D('match'))),
  }))
  return answer(
    req,
    search,
    criteria,
    body.attrs.test !== 'anyof',
    req.config.limits.max_results,
    child(body, D('prop')),
  )
}

/** CalendarServer's calendarserver-principal-search: every search token must match a name or an address. */
export function calendarserverPrincipalSearch(req: DavRequest, search: PrincipalSearch, body: XmlElement) {
  const names = SEARCHABLE.map(([n]) => n)
  const criteria = elements(body, CS('search-token')).map((t) => ({ names, text: textOf(t) }))
  const n = Number(textOf(child(child(body, CS('limit')) ?? x(CS('limit')), CS('nresults')) ?? x(CS('nresults'))))
  const limit =
    Number.isInteger(n) && n > 0 ? Math.min(n, req.config.limits.max_results) : req.config.limits.max_results
  return answer(req, search, criteria, body.attrs.test !== 'anyof', limit, child(body, D('prop')))
}

/**
 * RFC 3744 §9.3 principal-match with DAV:self: the user's principal and the groups it is in (its proxy groups).
 * Matching a principal property instead of self is not implemented (501).
 */
export async function principalMatch(req: DavRequest, body: XmlElement, memberships: () => Promise<readonly string[]>) {
  if (!child(body, D('self'))) throw new DavError(501)
  const pr = propRequestOf(child(body, D('prop')))
  const own = await resolve(req, { type: 'principal', account: req.principal.account })
  const responses = [propstatResponse(own.href, await propstats(own, req, pr))]
  for (const href of await memberships()) {
    const r = await resolve(req, parseDavPath(href) as DavPath)
    responses.push(propstatResponse(r.href, await propstats(r, req, pr)))
  }
  return multistatus(responses)
}
