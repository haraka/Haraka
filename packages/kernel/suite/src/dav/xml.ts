/**
 * A small XML 1.0 + Namespaces reader and writer for WebDAV bodies (RFC 4918 §8.1, §14). The reader keeps elements and
 * text, resolves prefixes to namespaces and refuses DOCTYPE and every entity but the five predefined ones and character
 * references, so external entities (XXE) and entity expansion bombs cannot occur.
 */

export const XML_NS = 'http://www.w3.org/XML/1998/namespace'

export interface XmlElement {
  /** Clark notation, `{namespace}local`; `{}local` for no namespace. */
  readonly name: string
  readonly ns: string
  readonly local: string
  /** Unprefixed attributes by local name, namespaced ones by Clark name. */
  readonly attrs: Readonly<Record<string, string>>
  readonly children: readonly XmlNode[]
}

export type XmlNode = XmlElement | string

export class XmlError extends Error {}

const MAX_DEPTH = 64
/**
 * Elements and text nodes per document: each costs about 200 bytes of heap, so a body of `<a/>` runs would otherwise
 * hold 50 times its size. A multiget of `max_results` (5000) hrefs needs about 15,000.
 */
export const MAX_XML_NODES = 100_000
/** Attributes and namespace declarations per tag; DAV clients write a handful, a root a few more. */
export const MAX_XML_ATTRIBUTES = 256
const NAME =
  /^[A-Za-z_\u00C0-\uFFFF][\w.\-\u00B7\u00C0-\uFFFF]*(?::[A-Za-z_\u00C0-\uFFFF][\w.\-\u00B7\u00C0-\uFFFF]*)?$/
const PREDEFINED: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

export const clark = (ns: string, local: string): string => `{${ns}}${local}`

function decodeEntities(s: string): string {
  if (!s.includes('&')) return s
  return s.replace(/&([^;&]*);?/g, (all, ref: string) => {
    if (!all.endsWith(';')) throw new XmlError('unterminated entity reference')
    const predefined = PREDEFINED[ref]
    if (predefined !== undefined) return predefined
    const m = /^#(?:x([0-9A-Fa-f]{1,6})|([0-9]{1,7}))$/.exec(ref)
    if (!m) throw new XmlError(`entity &${ref}; is not allowed`)
    const code = m[1] === undefined ? Number(m[2]) : Number.parseInt(m[1], 16)
    if (!validChar(code)) throw new XmlError(`character reference &${ref}; is not an XML character`)
    return String.fromCodePoint(code)
  })
}

const validChar = (c: number) =>
  c === 0x9 ||
  c === 0xa ||
  c === 0xd ||
  (c >= 0x20 && c <= 0xd7ff) ||
  (c >= 0xe000 && c <= 0xfffd) ||
  (c >= 0x10000 && c <= 0x10ffff)

/** The namespace declarations of an element, chained to its parent's: copying a scope per element is quadratic. */
interface Scope {
  readonly declared: ReadonlyMap<string, string>
  readonly parent: Scope | null
}

function lookup(scope: Scope | null, prefix: string): string | undefined {
  for (let s = scope; s !== null; s = s.parent) {
    const ns = s.declared.get(prefix)
    if (ns !== undefined) return ns
  }
  return undefined
}

const XML_SCOPE: Scope = { declared: new Map([['xml', XML_NS]]), parent: null }

interface Open {
  readonly qname: string
  readonly scope: Scope
  readonly attrs: Record<string, string>
  readonly children: XmlNode[]
  readonly prefixed: Record<string, string>
}

/** Parses a document; throws `XmlError` for anything malformed, a DOCTYPE, or an undeclared entity or prefix. */
export function parseXml(input: string | Uint8Array): XmlElement {
  let s = typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: true }).decode(input)
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1)
  // XML 1.0 §2.11 end-of-line handling
  s = s.replace(/\r\n?/g, '\n')
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the characters XML 1.0 §2.2 excludes
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(s)) throw new XmlError('invalid character')
  const stack: Open[] = []
  let root: XmlElement | null = null
  let i = 0
  let nodes = 0
  const counted = () => {
    if (++nodes > MAX_XML_NODES) throw new XmlError('too many nodes')
  }
  const top = () => stack.at(-1)
  const addText = (t: string) => {
    const o = top()
    if (o) {
      counted()
      o.children.push(t)
    } else if (t.trim() !== '') throw new XmlError('text outside the root element')
  }
  while (i < s.length) {
    const lt = s.indexOf('<', i)
    if (lt === -1) {
      addText(decodeEntities(s.slice(i)))
      break
    }
    if (lt > i) {
      const raw = s.slice(i, lt)
      if (raw.includes(']]>')) throw new XmlError('"]]>" in text')
      addText(decodeEntities(raw))
    }
    if (s.startsWith('<?', lt)) {
      const end = s.indexOf('?>', lt + 2)
      if (end === -1) throw new XmlError('unterminated processing instruction')
      i = end + 2
    } else if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4)
      if (end === -1) throw new XmlError('unterminated comment')
      i = end + 3
    } else if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9)
      if (end === -1) throw new XmlError('unterminated CDATA section')
      if (!top()) throw new XmlError('CDATA outside the root element')
      addText(s.slice(lt + 9, end))
      i = end + 3
    } else if (s.startsWith('<!', lt)) {
      throw new XmlError('DOCTYPE and other declarations are not allowed')
    } else if (s.startsWith('</', lt)) {
      const end = s.indexOf('>', lt)
      if (end === -1) throw new XmlError('unterminated end tag')
      const qname = s.slice(lt + 2, end).trim()
      const open = stack.pop()
      if (open?.qname !== qname) throw new XmlError(`mismatched end tag </${qname}>`)
      const el = finish(open)
      const parent = top()
      if (parent) parent.children.push(el)
      else root = el
      i = end + 1
    } else {
      if (root !== null) throw new XmlError('content after the root element')
      i = openTag(lt)
    }
  }
  if (stack.length) throw new XmlError(`unclosed element <${(top() as Open).qname}>`)
  if (root === null) throw new XmlError('no root element')
  return root

  function openTag(lt: number): number {
    let j = lt + 1
    const nameMatch = /^[^\s/>]+/.exec(s.slice(j, j + 1024))
    if (!nameMatch) throw new XmlError('bad start tag')
    const qname = nameMatch[0]
    if (!NAME.test(qname)) throw new XmlError(`bad element name ${qname}`)
    j += qname.length
    const raw: [string, string][] = []
    const seen = new Set<string>()
    for (;;) {
      const ws = /^\s*/.exec(s.slice(j, j + 256)) as RegExpExecArray
      j += ws[0].length
      if (j >= s.length) throw new XmlError('unterminated start tag')
      if (s[j] === '>' || s.startsWith('/>', j)) break
      if (ws[0] === '') throw new XmlError('attributes must be separated by white space')
      const m = /^([^\s=/>]+)\s*=\s*(["'])/.exec(s.slice(j, j + 1024))
      if (!m) throw new XmlError('bad attribute')
      const name = m[1] as string
      if (!NAME.test(name)) throw new XmlError(`bad attribute name ${name}`)
      const quote = m[2] as string
      const start = j + m[0].length
      const end = s.indexOf(quote, start)
      if (end === -1) throw new XmlError('unterminated attribute value')
      const value = s.slice(start, end)
      if (value.includes('<')) throw new XmlError('"<" in an attribute value')
      if (seen.has(name)) throw new XmlError(`duplicate attribute ${name}`)
      seen.add(name)
      if (seen.size > MAX_XML_ATTRIBUTES) throw new XmlError('too many attributes')
      counted()
      // XML 1.0 §3.3.3: white space characters in attribute values become spaces
      raw.push([name, decodeEntities(value.replace(/[\t\n]/g, ' '))])
      j = end + 1
    }
    const selfClosing = s[j] === '/'
    j += selfClosing ? 2 : 1
    if (stack.length >= MAX_DEPTH) throw new XmlError('elements nested too deeply')
    counted()
    const declared = new Map<string, string>()
    const attrs: Record<string, string> = {}
    const prefixed: Record<string, string> = {}
    for (const [name, value] of raw) {
      if (name === 'xmlns' || name.startsWith('xmlns:')) {
        const prefix = name === 'xmlns' ? '' : name.slice(6)
        if (prefix === 'xmlns' || (prefix === 'xml') !== (value === XML_NS) || (prefix !== '' && value === ''))
          throw new XmlError(`bad namespace declaration ${name}`)
        declared.set(prefix, value)
      } else if (name.includes(':')) prefixed[name] = value
      else attrs[name] = value
    }
    const parent = top()?.scope ?? XML_SCOPE
    const scope = declared.size ? { declared, parent } : parent
    const open: Open = { qname, scope, attrs, children: [], prefixed }
    if (selfClosing) {
      const el = finish(open)
      const parent = top()
      if (parent) parent.children.push(el)
      else root = el
    } else stack.push(open)
    return j
  }

  function finish(o: Open): XmlElement {
    const resolve = (qname: string, element: boolean): [string, string] => {
      const colon = qname.indexOf(':')
      if (colon === -1) return [element ? (lookup(o.scope, '') ?? '') : '', qname]
      const prefix = qname.slice(0, colon)
      const ns = lookup(o.scope, prefix)
      if (ns === undefined) throw new XmlError(`undeclared prefix ${prefix}`)
      return [ns, qname.slice(colon + 1)]
    }
    const [ns, local] = resolve(o.qname, true)
    const attrs = { ...o.attrs }
    for (const [qname, value] of Object.entries(o.prefixed)) {
      const [ans, alocal] = resolve(qname, false)
      const key = clark(ans, alocal)
      if (key in attrs) throw new XmlError(`duplicate attribute ${key}`)
      attrs[key] = value
    }
    return { name: clark(ns, local), ns, local, attrs, children: mergeText(o.children) }
  }
}

function mergeText(nodes: readonly XmlNode[]): XmlNode[] {
  const out: XmlNode[] = []
  for (const n of nodes) {
    const last = out.at(-1)
    if (typeof n === 'string' && typeof last === 'string') out[out.length - 1] = last + n
    else out.push(n)
  }
  return out
}

/** Child elements, optionally only those named `name` (Clark). */
export function elements(el: XmlElement, name?: string): XmlElement[] {
  const out: XmlElement[] = []
  for (const c of el.children) if (typeof c !== 'string' && (name === undefined || c.name === name)) out.push(c)
  return out
}

export const child = (el: XmlElement, name: string): XmlElement | undefined => elements(el, name)[0]

/** The concatenated text of an element and its descendants. */
export function textOf(el: XmlElement): string {
  let out = ''
  for (const c of el.children) out += typeof c === 'string' ? c : textOf(c)
  return out
}

/** Builds an element: `x('{DAV:}href', {}, '/dav/')`. */
export function x(
  name: string,
  attrs: Readonly<Record<string, string>> = {},
  ...children: (XmlNode | null | false | undefined | readonly XmlNode[])[]
): XmlElement {
  const close = name.indexOf('}')
  const flat: XmlNode[] = []
  for (const c of children) {
    if (c === null || c === false || c === undefined) continue
    if (Array.isArray(c)) flat.push(...(c as XmlNode[]))
    else flat.push(c as XmlNode)
  }
  return { name, ns: name.slice(1, close), local: name.slice(close + 1), attrs, children: flat }
}

/** Prefixes the writer uses for the namespaces DAV clients know; anything else gets `x0`, `x1`, … */
const PREFERRED: Readonly<Record<string, string>> = {
  'DAV:': 'd',
  'urn:ietf:params:xml:ns:carddav': 'card',
  'urn:ietf:params:xml:ns:caldav': 'cal',
  'http://calendarserver.org/ns/': 'cs',
  'http://apple.com/ns/ical/': 'ical',
  [XML_NS]: 'xml',
}

const escapeText = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: characters XML 1.0 cannot carry
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '\uFFFD')

const escapeAttr = (s: string) => escapeText(s).replace(/"/g, '&quot;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;')

function namespacesOf(el: XmlElement, into: Set<string>): Set<string> {
  if (el.ns !== '') into.add(el.ns)
  for (const k of Object.keys(el.attrs))
    if (k.startsWith('{') && !k.startsWith('{}')) into.add(k.slice(1, k.indexOf('}')))
  for (const c of el.children) if (typeof c !== 'string') namespacesOf(c, into)
  return into
}

/** Serialises an element with every namespace declared on it; `declaration` adds the XML declaration. */
export function serializeXml(root: XmlElement, declaration = true): string {
  const prefixes = new Map<string, string>()
  let n = 0
  for (const ns of namespacesOf(root, new Set())) {
    let p = PREFERRED[ns]
    if (p === undefined) p = `x${n++}`
    prefixes.set(ns, p)
  }
  const qname = (ns: string, local: string) => (ns === '' ? local : `${prefixes.get(ns)}:${local}`)
  const parts: string[] = declaration ? ['<?xml version="1.0" encoding="utf-8"?>\n'] : []
  const write = (el: XmlElement, isRoot: boolean) => {
    const name = qname(el.ns, el.local)
    parts.push(`<${name}`)
    if (isRoot) for (const [ns, p] of prefixes) if (p !== 'xml') parts.push(` xmlns:${p}="${escapeAttr(ns)}"`)
    for (const [k, v] of Object.entries(el.attrs)) {
      const key = k.startsWith('{') ? qname(k.slice(1, k.indexOf('}')), k.slice(k.indexOf('}') + 1)) : k
      parts.push(` ${key}="${escapeAttr(v)}"`)
    }
    if (el.children.length === 0) {
      parts.push('/>')
      return
    }
    parts.push('>')
    for (const c of el.children) {
      if (typeof c === 'string') parts.push(escapeText(c))
      else write(c, false)
    }
    parts.push(`</${name}>`)
  }
  write(root, true)
  return parts.join('')
}
