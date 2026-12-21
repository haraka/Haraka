import { type PropRequest, propRequestIn } from './props.ts'
import { D, DavError, type PropStat, readBody } from './http.ts'
import { child, elements, parseXml, XmlError, type XmlElement, x } from './xml.ts'

/** Request bodies other than PUT: PROPFIND, PROPPATCH, MKCOL and REPORT XML. */
export const MAX_XML_BODY = 4 * 1024 * 1024

/** The request's XML body, or null when it has none; unparsable XML is 400. */
export async function xmlBody(request: Request, maxBytes = MAX_XML_BODY): Promise<XmlElement | null> {
  const bytes = await readBody(request, maxBytes)
  if (bytes.byteLength === 0) return null
  try {
    return parseXml(bytes)
  } catch (err) {
    if (err instanceof XmlError || err instanceof TypeError) throw new DavError(400)
    throw err
  }
}

/** PROPFIND body (RFC 4918 §14.20); none is DAV:allprop. */
export function propfindRequest(body: XmlElement | null): PropRequest {
  if (body === null) return { type: 'allprop', include: [] }
  if (body.name !== D('propfind')) throw new DavError(400)
  const request = propRequestIn(body)
  if (request === null) throw new DavError(400)
  return request
}

/** RFC 4918 §10.6 Overwrite. */
export function overwriteOf(request: Request): boolean {
  const v = request.headers.get('overwrite')?.trim().toUpperCase() ?? 'T'
  if (v !== 'T' && v !== 'F') throw new DavError(400)
  return v === 'T'
}

/** Groups `[element, status, error?]` results into propstats. */
export function grouped(results: readonly (readonly [XmlElement, number, XmlElement?])[]): PropStat[] {
  const out: (PropStat & { props: XmlElement[] })[] = []
  for (const [el, status, error] of results) {
    let g = out.find((p) => p.status === status && p.error?.name === error?.name)
    if (!g) {
      g = { status, props: [], ...(error && { error }) }
      out.push(g)
    }
    g.props.push(x(el.name))
  }
  return out
}

export const protectedProperty = () => x(D('cannot-modify-protected-property'))

/** A COPY or MOVE result: 201 names the new resource (RFC 9110 §15.3.2), 204 replaced one. `etag` is the quoted header value. */
export const copied = (result: { created: boolean; etag: string }, target: URL): Response =>
  new Response(null, {
    status: result.created ? 201 : 204,
    headers: { etag: result.etag, ...(result.created && { location: target.href }) },
  })

/** Sets/removes from a DAV:propertyupdate or DAV:mkcol body, in document order. */
export function instructions(body: XmlElement): [XmlElement, XmlElement | null][] {
  const out: [XmlElement, XmlElement | null][] = []
  for (const op of elements(body)) {
    const prop = child(op, D('prop'))
    if (op.name === D('set') && prop) for (const p of elements(prop)) out.push([p, p])
    else if (op.name === D('remove') && prop) for (const p of elements(prop)) out.push([p, null])
    else throw new DavError(400)
  }
  return out
}
