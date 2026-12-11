import { D, DavError, multistatus, propstatResponse } from './http.ts'
import { parseDavPath } from './paths.ts'
import { propstats } from './props.ts'
import { type DavRequest, type Resource, resolve } from './resource.ts'
import { clark, elements, type XmlElement, type XmlNode, x } from './xml.ts'

const MAX_DEPTH = 3
const READ = '{DAV:}read' as const

/** A DAV:property request (RFC 3253 §3.8): the property, and what to report of the resources its hrefs name. */
const nameOf = (el: XmlElement) => clark(el.attrs.namespace ?? 'DAV:', el.attrs.name ?? '')

async function expanded(req: DavRequest, r: Resource, wanted: readonly XmlElement[], depth: number) {
  const stats = await propstats(r, req, { type: 'prop', props: wanted.map((w) => x(nameOf(w))) })
  const out = []
  for (const stat of stats) {
    if (stat.status !== 200) {
      out.push(stat)
      continue
    }
    const props: XmlElement[] = []
    for (const prop of stat.props) {
      const sub = elements(wanted.find((w) => nameOf(w) === prop.name) as XmlElement, D('property'))
      if (!sub.length || depth >= MAX_DEPTH) {
        props.push(prop)
        continue
      }
      const children: XmlNode[] = []
      for (const c of prop.children) {
        const href = typeof c !== 'string' && c.name === D('href') ? String(c.children[0] ?? '') : null
        if (href === null) {
          children.push(c)
          continue
        }
        children.push(await member(req, href, sub, depth + 1))
      }
      props.push(x(prop.name, {}, ...children))
    }
    out.push({ ...stat, props })
  }
  return out
}

/** One href of an expanded property as a nested DAV:response; one the user cannot read is a 404 there. */
async function member(req: DavRequest, href: string, wanted: readonly XmlElement[], depth: number) {
  const path = parseDavPath(new URL(href, req.url).pathname)
  const r =
    path &&
    (await resolve(req, path).catch((err: unknown) => {
      if (err instanceof DavError) return null
      throw err
    }))
  if (!r?.exists || !r.privileges.has(READ))
    return x(D('response'), {}, x(D('href'), {}, href), x(D('status'), {}, 'HTTP/1.1 404 Not Found'))
  return propstatResponse(href, await expanded(req, r, wanted, depth))
}

/** RFC 3253 §3.8 expand-property: the requested properties, hrefs replaced by the named resources' properties. */
export async function expandProperty(req: DavRequest, r: Resource, body: XmlElement): Promise<Response> {
  return multistatus([propstatResponse(r.href, await expanded(req, r, elements(body, D('property')), 0))])
}
