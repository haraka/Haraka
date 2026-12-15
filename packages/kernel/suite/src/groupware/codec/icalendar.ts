import type { JCal, JCalComponent, JCalParameters, JCalProperty, JCalValue } from '../content-line.ts'
import type { InvalidDataReason } from '../errors.ts'
import { ICAL_DEFAULT_TYPES, ICAL_MULTI_VALUED, ICAL_STRICT } from './ical-types.ts'
import {
  checkName,
  type ContentLine,
  contentLines,
  foldLine,
  formatParamValue,
  invalid,
  propertyName,
  type RawParam,
} from './lines.ts'
import {
  escapeText,
  formatDate,
  formatDateTime,
  formatFloat,
  formatInteger,
  formatPeriod,
  formatRecur,
  formatUtcOffset,
  parseBoolean,
  parseDate,
  parseDateTime,
  parseDuration,
  parseFloatValue,
  parseInteger,
  parsePeriod,
  parseRecur,
  parseUtcOffset,
  splitEscaped,
  unescapeText,
} from './values.ts'

/** jCal parameters from raw ones: VALUE is taken out (RFC 7265 §3.5.1), repeated names merge, lists become arrays. */
export function jcalParams(raw: readonly RawParam[]): { params: JCalParameters; valueType: string | null } {
  if (raw.length === 0) return { params: {}, valueType: null }
  if (raw.length === 1) {
    const p = raw[0] as RawParam
    if (p.name === 'value') return { params: {}, valueType: (p.values[0] ?? '').toLowerCase() }
    const val = p.values.length === 1 ? (p.values[0] as string) : p.values.length === 0 ? '' : [...p.values]
    return { params: { [p.name]: val }, valueType: null }
  }
  let valueType: string | null = null
  // one list per name, appended in place: copying it per repeat was quadratic in a hostile line
  const lists = new Map<string, string[]>()
  for (const p of raw) {
    if (p.name === 'value') {
      valueType = (p.values[0] ?? '').toLowerCase()
      continue
    }
    let list = lists.get(p.name)
    if (list === undefined) {
      list = []
      lists.set(p.name, list)
    }
    for (const v of p.values) list.push(v)
  }
  const params: Record<string, string | string[]> = {}
  for (const [name, values] of lists)
    params[name] = values.length === 1 ? (values[0] as string) : values.length === 0 ? '' : values
  return { params, valueType }
}

type Parsed = JCalValue | null

/** One value of `type`; null when it does not parse. */
function parseIcalValue(type: string, raw: string): Parsed {
  switch (type) {
    case 'text':
      return unescapeText(raw)
    case 'date':
      return parseDate(raw)
    case 'date-time':
      return parseDateTime(raw)
    case 'time': {
      const m = /^(\d{2})(\d{2})(\d{2})(Z?)$/i.exec(raw)
      return m ? `${m[1]}:${m[2]}:${m[3]}${m[4] ? 'Z' : ''}` : null
    }
    case 'duration':
      return parseDuration(raw)
    case 'period':
      return parsePeriod(raw)
    case 'recur':
      return parseRecur(raw)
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

const REASON: Readonly<Record<string, InvalidDataReason>> = { rrule: 'recurrence', exrule: 'recurrence' }

function propertyValues(name: string, type: string, raw: string, line: ContentLine): JCalValue[] | null {
  if (type === 'unknown') return [raw]
  if (name === 'geo' && type === 'float') {
    const parts = raw.split(/[;,]/).map(parseFloatValue)
    return parts.length === 2 && parts[0] !== null && parts[1] !== null ? [parts as number[]] : null
  }
  if (name === 'request-status' && type === 'text') return [splitEscaped(raw, ';').map(unescapeText)]
  const items = ICAL_MULTI_VALUED.has(name) ? (type === 'text' ? splitEscaped(raw, ',') : raw.split(',')) : [raw]
  const out: JCalValue[] = []
  for (const item of items) {
    const v = parseIcalValue(type, item)
    if (v === null) {
      if (ICAL_STRICT.has(name))
        throw invalid(REASON[name] ?? 'date', `line ${line.line}: bad ${type} value in ${name.toUpperCase()}: '${raw}'`)
      return null
    }
    out.push(v)
  }
  return out
}

export function icalProperty(line: ContentLine): JCalProperty {
  const name = line.name.toLowerCase()
  const { params, valueType } = jcalParams(line.params)
  const defaultType = ICAL_DEFAULT_TYPES.get(name)
  let type = valueType ?? defaultType ?? 'unknown'
  // Clients write all-day DTSTART/DTEND/EXDATE without VALUE=DATE.
  if (valueType === null && type === 'date-time' && /^\d{8}(?:,\d{8})*$/.test(line.value)) type = 'date'
  // RFC 5545 §4's own example (and clients) write an absolute TRIGGER without VALUE=DATE-TIME.
  if (valueType === null && type === 'duration' && parseDateTime(line.value) !== null) type = 'date-time'
  const values = propertyValues(name, type, line.value, line)
  return values ? [name, params, type, ...values] : [name, params, 'unknown', line.value]
}

interface Building {
  readonly name: string
  readonly props: JCalProperty[]
  readonly comps: JCalComponent[]
}

/**
 * Parses one VCALENDAR (RFC 5545 §3.4) into jCal. Client quirks it accepts: CRLF, bare LF or bare CR line ends (folds
 * removed on the bytes), non-UTF-8 input as Windows-1252, lower-case names, blank lines, no VERSION/PRODID, DATE values
 * in DATE-TIME properties, GEO with a comma. A malformed value of a property other than the date, recurrence and
 * trigger ones becomes `unknown` and keeps its raw text.
 */
export function parseICalendar(bytes: Uint8Array): JCal {
  const stack: Building[] = []
  let root: JCal | null = null
  for (const line of contentLines(bytes)) {
    if (line.group !== null) throw invalid('syntax', `line ${line.line}: property groups are vCard-only`)
    if (root) throw invalid('syntax', `line ${line.line}: content after END:VCALENDAR`)
    if (line.name === 'BEGIN') {
      stack.push({ name: checkName(line.value.trim()).toLowerCase(), props: [], comps: [] })
      continue
    }
    const top = stack.at(-1)
    if (!top) throw invalid('syntax', `line ${line.line}: ${line.name} outside BEGIN:VCALENDAR`)
    if (line.name === 'END') {
      if (line.value.trim().toLowerCase() !== top.name)
        throw invalid('syntax', `line ${line.line}: END:${line.value} does not close ${top.name.toUpperCase()}`)
      stack.pop()
      const comp: JCalComponent = [top.name, top.props, top.comps]
      const parent = stack.at(-1)
      if (parent) parent.comps.push(comp)
      else root = comp
      continue
    }
    top.props.push(icalProperty(line))
  }
  if (stack.length > 0) throw invalid('syntax', `missing END:${(stack.at(-1) as Building).name.toUpperCase()}`)
  if (!root) throw invalid('syntax', 'no BEGIN:VCALENDAR')
  if (root[0] !== 'vcalendar') throw invalid('syntax', `top-level component is ${root[0].toUpperCase()}`)
  return root
}

function formatIcalValue(type: string, v: JCalValue): string {
  switch (type) {
    case 'text':
      return escapeText(String(v))
    case 'date':
      return formatDate(String(v))
    case 'date-time':
      return formatDateTime(String(v))
    case 'time':
      return String(v).replaceAll(':', '')
    case 'period':
      return formatPeriod(v as readonly JCalValue[])
    case 'recur':
      return formatRecur(v as { readonly [part: string]: JCalValue })
    case 'utc-offset':
      return formatUtcOffset(String(v))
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

const utf8Encoder = new TextEncoder()

export function formatParams(params: JCalParameters, skip?: string): string {
  let out = ''
  for (const name in params) {
    if (name === skip) continue
    const value = params[name]
    const upper = checkName(name).toUpperCase()
    if (Array.isArray(value)) {
      let joined = ''
      for (let i = 0; i < value.length; i++) {
        if (i > 0) joined += ','
        joined += formatParamValue(value[i] as string)
      }
      out += `;${upper}=${joined}`
    } else {
      out += `;${upper}=${formatParamValue(value as string)}`
    }
  }
  return out
}

function formatValues(type: string, values: readonly JCalValue[]): string {
  if (values.length === 1) {
    const first = values[0] as JCalValue
    if (Array.isArray(first) && type !== 'period') {
      let out = ''
      for (let i = 0; i < first.length; i++) {
        if (i > 0) out += ';'
        out += formatIcalValue(type, first[i] as JCalValue)
      }
      return out
    }
    return formatIcalValue(type, first)
  }
  return values.map((v) => formatIcalValue(type, v)).join(',')
}

/** The value as written in iCalendar, before escaping is undone: the UUIDv5 name of draft-ietf-calext-jscalendar-icalendar §2.1.4. */
export const icalValueText = (prop: JCalProperty): string => formatValues(prop[2], prop.slice(3))

export function formatIcalProperty(prop: JCalProperty): string {
  const [name, params, type, ...values] = prop
  const defaultType = ICAL_DEFAULT_TYPES.get(name)
  const valueParam = type === 'unknown' || type === defaultType ? '' : `;VALUE=${type.toUpperCase()}`
  return foldLine(`${propertyName(name)}${formatParams(params)}${valueParam}:${formatValues(type, values)}`)
}

function formatComponent(comp: JCalComponent, out: string[]): void {
  const [name, props, comps] = comp
  checkName(name)
  out.push(foldLine(`BEGIN:${name.toUpperCase()}`))
  for (const p of props) out.push(formatIcalProperty(p))
  for (const c of comps) formatComponent(c, out)
  out.push(foldLine(`END:${name.toUpperCase()}`))
}

/** CRLF line ends, folding at 75 octets, UTF-8 (RFC 5545 §3.1). */
export function serializeICalendar(ical: JCal): Uint8Array {
  const out: string[] = []
  formatComponent(ical, out)
  return utf8Encoder.encode(out.join(''))
}
