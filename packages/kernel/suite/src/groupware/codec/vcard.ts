import type { JCalValue, JCard, JCardProperty, VCardDocument, VCardVersion } from '../content-line.ts'
import { type ContentLine, checkName, contentLines, foldLine, invalid, propertyName } from './lines.ts'
import { jcalParams, formatParams } from './icalendar.ts'
import {
  escapeText,
  formatFloat,
  formatInteger,
  parseBoolean,
  parseFloatValue,
  parseInteger,
  parseUtcOffset,
  splitEscaped,
  unescapeText,
} from './values.ts'
import {
  VCARD3_DEFAULT_TYPES,
  VCARD4_DEFAULT_TYPES,
  VCARD_LIST_PARAMS,
  VCARD_MEDIA,
  VCARD_MULTI_VALUED,
  VCARD_STRUCTURED,
} from './vcard-types.ts'

const ZONE = '(Z|[+-]\\d{2}(?::?\\d{2})?)?'

/** RFC 6350 §4.3.1 (basic or extended) → RFC 7095 §3.5.3. */
export function vcardDate(raw: string): string | null {
  let m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(raw)
  if (m) return `${m[1]}-${m[2]}-${m[3]}`
  if (/^\d{4}-\d{2}$/.test(raw) || /^\d{4}$/.test(raw) || /^--\d{2}$/.test(raw) || /^---\d{2}$/.test(raw)) return raw
  m = /^--(\d{2})-?(\d{2})$/.exec(raw)
  return m ? `--${m[1]}-${m[2]}` : null
}

const zoneExt = (z: string | undefined): string => {
  if (!z || z === 'Z') return z ?? ''
  return z.length === 5 ? `${z.slice(0, 3)}:${z.slice(3)}` : z
}

const VCARD_TIME_RE = new RegExp(
  `^(?:(\\d{2})(?::?(\\d{2})(?::?(\\d{2}))?)?|-(\\d{2})(?::?(\\d{2}))?|--(\\d{2}))${ZONE}$`,
)

/** RFC 6350 §4.3.2 → RFC 7095 §3.5.4. */
export function vcardTime(raw: string): string | null {
  const m = VCARD_TIME_RE.exec(raw)
  if (!m) return null
  const zone = zoneExt(m[7])
  if (m[1] !== undefined) return `${[m[1], m[2], m[3]].filter((p) => p !== undefined).join(':')}${zone}`
  if (m[4] !== undefined) return `-${[m[4], m[5]].filter((p) => p !== undefined).join(':')}${zone}`
  return `--${m[6]}${zone}`
}

/** RFC 6350 §4.3.3: a date without reduced accuracy, `T`, a time without truncation. */
export function vcardDateTime(raw: string): string | null {
  const t = raw.search(/[Tt]/)
  if (t <= 0) return null
  const date = vcardDate(raw.slice(0, t))
  const time = vcardTime(raw.slice(t + 1))
  if (!date || !time || /^\d{4}(?:-\d{2})?$|^--\d{2}$/.test(date) || time.startsWith('-')) return null
  return `${date}T${time}`
}

export function vcardDateAndOrTime(raw: string): string | null {
  if (/^[Tt]/.test(raw)) {
    const time = vcardTime(raw.slice(1))
    return time ? `T${time}` : null
  }
  return vcardDateTime(raw) ?? vcardDate(raw)
}

/** jCard extended → vCard basic (RFC 6350 §4.3): reduced forms (`YYYY-MM`, `--MM`) keep their hyphens. */
export function basicDateTime(v: string): string {
  const t = v.indexOf('T')
  const date = t < 0 ? v : v.slice(0, t)
  const basicDate = /^\d{4}-\d{2}-\d{2}$|^--\d{2}-\d{2}$/.test(date) ? date.replace(/(\d)-(\d)/g, '$1$2') : date
  if (t < 0) return basicDate
  const time = v.slice(t + 1).replace(/(\d):(\d)/g, '$1$2')
  return `${basicDate}T${time}`
}

function parseVCardValue(type: string, raw: string): JCalValue | null {
  switch (type) {
    case 'text':
      return unescapeText(raw)
    case 'date':
      return vcardDate(raw)
    case 'time':
      return vcardTime(raw)
    case 'date-time':
      return vcardDateTime(raw)
    case 'date-and-or-time':
      return vcardDateAndOrTime(raw)
    case 'timestamp': {
      const v = vcardDateTime(raw)
      return v && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v) ? v : null
    }
    case 'utc-offset':
      return parseUtcOffset(raw)
    case 'integer':
      return parseInteger(raw)
    case 'float':
      return parseFloatValue(raw)
    case 'boolean':
      return parseBoolean(raw)
    default:
      return raw
  }
}

function structuredValue(name: string, raw: string): JCalValue {
  const shape = VCARD_STRUCTURED.get(name)
  const components = splitEscaped(raw, ';').map((c) => {
    if (shape !== 'list') return unescapeText(c)
    const items = splitEscaped(c, ',').map(unescapeText)
    return items.length === 1 ? (items[0] as string) : items
  })
  return shape === 'list' || components.length > 1 ? components : (components[0] as string)
}

function values(name: string, type: string, raw: string): JCalValue[] | null {
  if (type === 'unknown') return [raw]
  if (name === 'geo' && type === 'float') {
    const parts = raw.split(/[;,]/).map(parseFloatValue)
    return parts.length === 2 && parts[0] !== null && parts[1] !== null ? [parts as number[]] : null
  }
  if (type === 'text' && VCARD_STRUCTURED.has(name)) return [structuredValue(name, raw)]
  const items = type === 'text' && VCARD_MULTI_VALUED.has(name) ? splitEscaped(raw, ',') : [raw]
  const out: JCalValue[] = []
  for (const item of items) {
    const v = parseVCardValue(type, item)
    if (v === null) return null
    out.push(v)
  }
  return out
}

const mediaType = (top: string, t: string): string => (t.includes('/') ? t.toLowerCase() : `${top}/${t.toLowerCase()}`)

/**
 * vCard 3.0 forms mapped to vCard 4.0: TYPE=pref → PREF=1, ENCODING=b media → `data:` URIs, GEO `lat;lon` → a
 * `geo:` URI, Apple's X-APPLE-OMIT-YEAR birthdays → truncated dates, X-ADDRESSBOOKSERVER-KIND/MEMBER → KIND/MEMBER.
 */
function from3(prop: [string, Record<string, string | string[]>, string, ...JCalValue[]]): JCardProperty {
  let [name, params, type, ...vals] = prop
  const types = params.type === undefined ? [] : Array.isArray(params.type) ? params.type : [params.type]
  if (types.includes('pref')) {
    const rest = types.filter((t) => t !== 'pref')
    if (rest.length === 0) delete params.type
    else params.type = rest.length === 1 ? (rest[0] as string) : rest
    params.pref ??= '1'
  }
  const encoding = typeof params.encoding === 'string' ? params.encoding.toLowerCase() : null
  const top = VCARD_MEDIA.get(name)
  if (top && (encoding === 'b' || encoding === 'base64')) {
    const media = typeof params.type === 'string' ? mediaType(top, params.type) : null
    delete params.encoding
    if (media) delete params.type
    vals = [`data:${media ?? ''};base64,${String(vals[0]).replace(/\s+/g, '')}`]
    type = 'uri'
  }
  if (name === 'geo' && type === 'float') {
    const [lat, lon] = vals[0] as number[]
    vals = [`geo:${formatFloat(lat as number)},${formatFloat(lon as number)}`]
    type = 'uri'
  }
  const omit = params['x-apple-omit-year']
  if (typeof omit === 'string' && typeof vals[0] === 'string' && vals[0].startsWith(`${omit}-`)) {
    vals = [`--${vals[0].slice(5)}`]
    delete params['x-apple-omit-year']
  }
  if (name === 'x-addressbookserver-kind') name = 'kind'
  if (name === 'x-addressbookserver-member') name = 'member'
  return [name, params, type, ...vals]
}

function vcardProperty(line: ContentLine, version: VCardVersion): JCardProperty {
  const name = line.name.toLowerCase()
  const raw = line.params.map((p) => {
    if (p.values.length === 0) return { name: 'type', values: [p.name] }
    if (!VCARD_LIST_PARAMS.has(p.name)) return p
    const list = p.values.flatMap((v) => v.split(','))
    return { name: p.name, values: p.name === 'type' ? list.map((v) => v.toLowerCase()) : list }
  })
  const { params, valueType } = jcalParams(raw)
  const mutable = params as Record<string, string | string[]>
  if (line.group !== null) mutable.group = line.group.toLowerCase()
  const defaults = version === '3.0' ? VCARD3_DEFAULT_TYPES : VCARD4_DEFAULT_TYPES
  const defaultType = defaults.get(name)
  // vCard 3.0 VALUE=date/date-time on BDAY/REV names what 4.0 calls date-and-or-time/timestamp.
  const date3 =
    version === '3.0' &&
    (valueType === 'date' || valueType === 'date-time') &&
    (defaultType === 'date-and-or-time' || defaultType === 'timestamp')
  const type = date3 ? (defaultType as string) : (valueType ?? defaultType ?? 'unknown')
  let parsedType = type
  let vals = values(name, type, line.value)
  if (vals === null && version === '3.0' && (name === 'rev' || name === 'bday')) {
    parsedType = 'date-and-or-time'
    vals = values(name, parsedType, line.value)
  }
  const prop: [string, Record<string, string | string[]>, string, ...JCalValue[]] = vals
    ? [name, mutable, parsedType, ...vals]
    : [name, mutable, 'unknown', line.value]
  return version === '3.0' ? from3(prop) : prop
}

/** vCard 3.0 or 4.0 → jCard with vCard 4.0 value types; `version` keeps the source version. */
export function parseVCard(bytes: Uint8Array): VCardDocument {
  const lines = contentLines(bytes)
  const first = lines[0]
  const last = lines.at(-1)
  if (first?.name !== 'BEGIN' || first.value.trim().toUpperCase() !== 'VCARD') throw invalid('syntax', 'no BEGIN:VCARD')
  if (!last || last === first || last.name !== 'END' || last.value.trim().toUpperCase() !== 'VCARD')
    throw invalid('syntax', 'no END:VCARD at the end')
  const body = lines.slice(1, -1)
  const nested = body.find((l) => l.name === 'BEGIN' || l.name === 'END')
  if (nested) throw invalid('syntax', `line ${nested.line}: one vCard per object`)
  const versionLine = body.find((l) => l.name === 'VERSION')
  const declared = versionLine?.value.trim() ?? '3.0'
  if (declared !== '3.0' && declared !== '4.0') throw invalid('version', `vCard version ${declared} is not supported`)
  const version: VCardVersion = declared
  const props: JCardProperty[] = [['version', {}, 'text', '4.0']]
  for (const line of body) if (line.name !== 'VERSION') props.push(vcardProperty(line, version))
  return { version, card: ['vcard', props] }
}

function formatVCardValue(type: string, v: JCalValue): string {
  switch (type) {
    case 'text':
      return escapeText(String(v))
    case 'date':
    case 'time':
    case 'date-time':
    case 'date-and-or-time':
    case 'timestamp':
      return basicDateTime(String(v))
    case 'utc-offset':
      return String(v).replace(':', '')
    case 'integer':
      return formatInteger(Number(v))
    case 'float':
      return formatFloat(Number(v))
    case 'boolean':
      return v ? 'TRUE' : 'FALSE'
    default:
      return String(v)
  }
}

function formatStructured(v: readonly JCalValue[]): string {
  return v
    .map((c) => (Array.isArray(c) ? c.map((i) => escapeText(String(i))).join(',') : escapeText(String(c))))
    .join(';')
}

function formatValues(type: string, vals: readonly JCalValue[]): string {
  if (Array.isArray(vals[0])) return formatStructured(vals[0] as readonly JCalValue[])
  return vals.map((v) => formatVCardValue(type, v)).join(',')
}

const DATA_URI = /^data:([^;,]*)(?:;[^,]*)?;base64,(.*)$/s

/** vCard 4.0 forms back to 3.0: the reverse of `from3`, plus TEL `tel:` URIs as text. */
function to3(prop: JCardProperty): { prop: JCardProperty; type3: string | null } {
  let [name, params, type, ...vals] = prop
  const p: Record<string, string | readonly string[]> = { ...params }
  if (p.pref !== undefined) {
    if (p.pref === '1') {
      const types = p.type === undefined ? [] : Array.isArray(p.type) ? p.type : [p.type as string]
      p.type = [...types, 'pref']
    }
    delete p.pref
  }
  let type3: string | null = null
  const media = DATA_URI.exec(String(vals[0]))
  if (VCARD_MEDIA.has(name) && type === 'uri' && media) {
    const sub = (media[1] ?? '').split('/')[1]
    p.encoding = 'b'
    if (sub) p.type = sub.toUpperCase()
    vals = [media[2] as string]
    type3 = 'binary'
  }
  if (name === 'geo' && type === 'uri') {
    const g = /^geo:([^,;]+),([^,;]+)/.exec(String(vals[0]))
    if (g) {
      vals = [[Number(g[1]), Number(g[2])]]
      type = 'float'
    }
  }
  if (name === 'tel' && type === 'uri' && String(vals[0]).startsWith('tel:')) {
    vals = [String(vals[0]).slice(4)]
    type = 'text'
  }
  // RFC 2426 §3.6.7: a 3.0 UID is always text
  if (name === 'uid') type = 'text'
  if (
    (type === 'date-and-or-time' || type === 'date') &&
    typeof vals[0] === 'string' &&
    /^--\d{2}-\d{2}$/.test(vals[0])
  ) {
    vals = [`1604-${vals[0].slice(2)}`]
    p['x-apple-omit-year'] = '1604'
  }
  if (name === 'kind') name = 'x-addressbookserver-kind'
  if (name === 'member') name = 'x-addressbookserver-member'
  return { prop: [name, p, type, ...vals], type3 }
}

const DEFAULT3: ReadonlyMap<string, string> = new Map([
  ...VCARD3_DEFAULT_TYPES,
  ['photo', 'binary'],
  ['logo', 'binary'],
  ['sound', 'binary'],
  ['key', 'binary'],
])

function formatProperty(prop: JCardProperty, version: VCardVersion): string {
  let p = prop
  let defaults = VCARD4_DEFAULT_TYPES
  let type3: string | null = null
  if (version === '3.0') {
    ;({ prop: p, type3 } = to3(prop))
    defaults = DEFAULT3
  }
  const [name, params, type, ...vals] = p
  const group = typeof params.group === 'string' ? `${checkName(params.group)}.` : ''
  const shownType = type3 ?? type
  const valueParam =
    shownType === 'unknown' || shownType === (defaults.get(name) ?? null)
      ? ''
      : `;VALUE=${version === '3.0' ? valueName3(shownType, vals[0]) : shownType}`
  const text = version === '3.0' && EXTENDED_3.has(type) ? vals.map(String).join(',') : formatValues(type, vals)
  return foldLine(`${group}${propertyName(name)}${formatParams(params, 'group')}${valueParam}:${text}`)
}

/** vCard 3.0 has DATE and DATE-TIME where 4.0 has DATE-AND-OR-TIME and TIMESTAMP (RFC 2426 §4). */
const valueName3 = (type: string, v: JCalValue | undefined): string =>
  type === 'date-and-or-time' || type === 'timestamp' ? (String(v).includes('T') ? 'date-time' : 'date') : type

/** vCard 3.0 clients write and expect the ISO 8601 extended form (RFC 2426 §3.1.5 examples). */
const EXTENDED_3 = new Set(['date', 'date-time', 'date-and-or-time', 'timestamp', 'utc-offset'])

const vcardEncoder = new TextEncoder()

/** Writes `version`, defaulting to the document's own (RFC 6352 §5.1.1 lets a client ask for 3.0). */
export function serializeVCard(doc: VCardDocument, version: VCardVersion = doc.version): Uint8Array {
  const out = ['BEGIN:VCARD\r\n', `VERSION:${version}\r\n`]
  for (const prop of (doc.card as JCard)[1]) if (prop[0] !== 'version') out.push(formatProperty(prop, version))
  out.push('END:VCARD\r\n')
  return vcardEncoder.encode(out.join(''))
}
