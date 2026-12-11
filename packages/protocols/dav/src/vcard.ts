import type { JCalValue, JCardProperty, StoredObject, VCardDocument, VCardVersion } from 'haraka-suite/groupware'
import type { ParsedCard } from 'haraka-suite/groupware'
import { CARD, DavError } from './http.ts'
import type { LiveProperty } from './props.ts'
import type { DavRequest } from './resource.ts'
import { child, elements, type XmlElement, x } from './xml.ts'

/** text/vcard (RFC 6350), and the vCard 3.0 types RFC 2425/2426 and older clients use. */
export const isVCardType = (type: string): boolean =>
  type === 'text/vcard' || type === 'text/x-vcard' || type === 'text/directory'

const VERSIONS: readonly VCardVersion[] = ['3.0', '4.0']
const decoder = new TextDecoder()
const encoder = new TextEncoder()

const docOf = (o: StoredObject): VCardDocument => (o.parsed as ParsedCard).vcard

/**
 * The bytes of an address object in `version` with only `names` (upper-case; null = all), RFC 6352 §10.4. The stored
 * bytes when nothing changes; otherwise the codec writes a new card.
 */
export function vcardBytes(
  req: DavRequest,
  o: StoredObject,
  version: VCardVersion | null,
  names: ReadonlyMap<string, boolean> | null,
): Uint8Array {
  const data = o.data as Uint8Array
  if (names === null && (version === null || o.parsed === undefined || docOf(o).version === version)) return data
  // without a codec the stored representation is all there is
  if (req.vcard === undefined) {
    if (names === null) return data
    throw new DavError(501)
  }
  const doc = docOf(o)
  let props = doc.card[1]
  if (names !== null)
    props = props
      .filter((p) => p[0] === 'version' || names.has(p[0].toUpperCase()))
      .map((p) => (names.get(p[0].toUpperCase()) === true ? ([p[0], p[1], p[2], ''] as JCardProperty) : p))
  return req.vcard.serialize({ version: doc.version, card: ['vcard', props] }, version ?? doc.version)
}

/** The vCard version a CARDDAV:address-data element asks for (null: as stored); 403 for one this server cannot write. */
export function checkAddressData(requested: XmlElement): VCardVersion | null {
  const type = requested.attrs['content-type'] ?? 'text/vcard'
  const version = requested.attrs.version ?? null
  if (type !== 'text/vcard' || (version !== null && !VERSIONS.includes(version as VCardVersion)))
    throw new DavError(403, CARD('supported-address-data'))
  return version as VCardVersion | null
}

/** RFC 6352 §10.4 CARDDAV:address-data in a REPORT's DAV:prop. */
export const addressDataProperty: LiveProperty = {
  name: CARD('address-data'),
  applies: (r) => r.type === 'address-object',
  needs: { data: true, parsed: true },
  value(r, req, requested) {
    const version = checkAddressData(requested)
    const props = elements(requested, CARD('prop'))
    const names =
      child(requested, CARD('allprop')) || props.length === 0
        ? null
        : new Map(props.map((p) => [(p.attrs.name ?? '').toUpperCase(), p.attrs.novalue === 'yes']))
    return [decoder.decode(vcardBytes(req, r.object as StoredObject, version, names))]
  },
}

/**
 * GET of an address object (RFC 6352 §5.1.1): `Accept: text/vcard; version=3.0` picks the version, highest q first; no
 * version preference serves the stored bytes.
 */
export function getAddressObject(req: DavRequest, o: StoredObject): { body: Uint8Array; contentType: string } {
  const accept = req.request.headers.get('accept')
  let best: { version: VCardVersion; q: number } | null = null
  for (const range of accept?.split(',') ?? []) {
    const [type, ...params] = range.split(';').map((s) => s.trim().toLowerCase())
    if (type === undefined || !isVCardType(type)) continue
    let version: string | undefined
    let q = 1
    for (const p of params) {
      const [k, v = ''] = p.split('=').map((s) => s.trim().replace(/^"|"$/g, ''))
      if (k === 'version') version = v
      else if (k === 'q') q = Number(v)
    }
    if (VERSIONS.includes(version as VCardVersion) && q > 0 && (best === null || q > best.q))
      best = { version: version as VCardVersion, q }
  }
  const body = vcardBytes(req, o, best?.version ?? null, null)
  const version = body === o.data ? null : best?.version
  return { body, contentType: version ? `text/vcard; charset=utf-8; version=${version}` : o.contentType }
}

/** The text a text-match compares: values joined by `,`, structured components by `;` (RFC 6350 §3.3). */
function valueText(p: JCardProperty): string {
  const one = (v: JCalValue): string => {
    if (Array.isArray(v)) return v.map((c) => (Array.isArray(c) ? c.map(one).join(',') : one(c))).join(';')
    if (v !== null && typeof v === 'object') return Object.values(v).map(one).join(';')
    return v === null ? '' : String(v)
  }
  return p
    .slice(3)
    .map((v) => one(v as JCalValue))
    .join(',')
}

const COLLATIONS: Readonly<Record<string, (s: string) => string>> = {
  // RFC 4790 i;unicode-casemap (RFC 5051): case-folded, compatibility-decomposed
  'i;unicode-casemap': (s) => s.normalize('NFKD').toLowerCase(),
  'i;ascii-casemap': (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase()),
  'i;octet': (s) => s,
}

type Test = (value: string) => boolean

/**
 * RFC 6352 §10.5.4 CARDDAV:text-match and RFC 4791 §9.7.5 CALDAV:text-match (substring, default i;ascii-casemap);
 * an unknown collation fails the precondition of the element's own namespace.
 */
export function textMatch(el: XmlElement, defaultCollation = 'i;unicode-casemap'): Test {
  const fold = COLLATIONS[el.attrs.collation ?? defaultCollation]
  if (fold === undefined) throw new DavError(403, x(`{${el.ns}}supported-collation`))
  const type = el.attrs['match-type'] ?? 'contains'
  const negate = el.attrs['negate-condition'] === 'yes'
  const needle = fold(textContent(el))
  const match: Record<string, (h: string) => boolean> = {
    equals: (h) => h === needle,
    contains: (h) => h.includes(needle),
    'starts-with': (h) => h.startsWith(needle),
    'ends-with': (h) => h.endsWith(needle),
  }
  const test = match[type]
  if (test === undefined) throw new DavError(400)
  return (value) => test(fold(value)) !== negate
}

const textContent = (el: XmlElement) => el.children.filter((c) => typeof c === 'string').join('')

const combine = (anyof: boolean, tests: readonly boolean[]) => (anyof ? tests.some(Boolean) : tests.every(Boolean))

const testOf = (el: XmlElement) => {
  const t = el.attrs.test ?? 'anyof'
  if (t !== 'anyof' && t !== 'allof') throw new DavError(400)
  return t === 'anyof'
}

/** RFC 6352 §10.5.2 CARDDAV:param-filter. */
function paramFilter(el: XmlElement): (p: JCardProperty) => boolean {
  const name = el.attrs.name?.toLowerCase()
  if (!name) throw new DavError(400)
  const notDefined = child(el, CARD('is-not-defined')) !== undefined
  const tm = child(el, CARD('text-match'))
  const test = tm && textMatch(tm)
  return (p) => {
    let raw = p[1][name]
    // RFC 6350 §5.3: vCard 3.0's TYPE=pref is PREF in the 4.0 parse tree
    if (name === 'type' && p[1].pref !== undefined)
      raw = [...(raw === undefined ? [] : typeof raw === 'string' ? [raw] : raw), 'pref']
    if (notDefined) return raw === undefined
    if (raw === undefined) return false
    if (test === undefined) return true
    return (typeof raw === 'string' ? [raw] : raw).some((v) => test(v))
  }
}

/** RFC 6352 §10.5.1 CARDDAV:prop-filter: each property instance is tested on its own. */
function propFilter(el: XmlElement): (props: readonly JCardProperty[]) => boolean {
  const name = el.attrs.name?.toLowerCase()
  if (!name) throw new DavError(400)
  const anyof = testOf(el)
  const notDefined = child(el, CARD('is-not-defined')) !== undefined
  const texts = elements(el, CARD('text-match')).map((t) => textMatch(t))
  const params = elements(el, CARD('param-filter')).map(paramFilter)
  return (props) => {
    const matching = props.filter((p) => p[0] === name)
    if (notDefined) return matching.length === 0
    if (texts.length === 0 && params.length === 0) return matching.length > 0
    return matching.some((p) => {
      const value = valueText(p)
      return combine(anyof, [...texts.map((t) => t(value)), ...params.map((f) => f(p))])
    })
  }
}

/** RFC 6352 §10.5 CARDDAV:filter as a predicate over a card's properties; no prop-filter matches every card. */
export function cardFilter(el: XmlElement | undefined): (card: VCardDocument) => boolean {
  if (el === undefined) return () => true
  const anyof = testOf(el)
  const filters = elements(el, CARD('prop-filter')).map(propFilter)
  if (filters.length === 0) return () => true
  return (card) =>
    combine(
      anyof,
      filters.map((f) => f(card.card[1])),
    )
}

export const encodeText = (s: string): Uint8Array => encoder.encode(s)
