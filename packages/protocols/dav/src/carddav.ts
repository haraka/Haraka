import { CARD, D, DavError, multistatus, propstatResponse, statusResponse } from './http.ts'
import { propstats } from './props.ts'
import { objectResource, reportProps, scopeCollections, scopeOf } from './reports.ts'
import type { DavRequest, Resource } from './resource.ts'
import { cardFilter } from './vcard.ts'
import { child, textOf, type XmlElement, x } from './xml.ts'

/** RFC 6352 §8.6: the address objects matching CARDDAV:filter, at most CARDDAV:limit of them. */
export async function addressbookQuery(req: DavRequest, r: Resource, body: XmlElement): Promise<Response> {
  const scope = scopeOf(r)
  const { request: pr, fields: prFields } = reportProps(body)
  const matches = cardFilter(child(body, CARD('filter')))
  const limitEl = child(body, CARD('limit'))
  let limit = req.config.limits.max_results
  if (limitEl) {
    const n = Number(textOf(child(limitEl, CARD('nresults')) ?? x(CARD('nresults'))).trim())
    if (!Number.isInteger(n) || n < 1) throw new DavError(400)
    limit = Math.min(limit, n)
  }
  const store = await req.store(scope.account)
  const fields = { ...prFields, parsed: true }
  const responses: XmlElement[] = []
  let truncated = false
  scan: for (const collection of await scopeCollections(req, r, scope))
    for await (const page of store.get(collection.id, scope.only === null ? null : [scope.only], fields, req.signal))
      for (const o of page) {
        const parsed = o.parsed
        if (parsed?.kind !== 'addressbook' || !matches(parsed.vcard)) continue
        if (responses.length === limit) {
          truncated = true
          break scan
        }
        const m = objectResource(r, scope, collection, o)
        responses.push(propstatResponse(m.href, await propstats(m, req, pr)))
      }
  // RFC 6352 §8.6.1: a truncated result says so with a 507 for the request-URI
  if (truncated) responses.push(statusResponse(r.href, 507, x(D('number-of-matches-within-limits'))))
  return multistatus(responses)
}
