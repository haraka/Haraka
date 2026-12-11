import { deepEqual } from '../../../src/groupware/codec/jscal-in.ts'

export const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
export const dec = (b: Uint8Array): string => new TextDecoder().decode(b)

/** CRLF line ends, as the RFC examples mean them. */
export const crlf = (s: string): string => `${s.replace(/\r?\n/g, '\r\n')}${s.endsWith('\n') ? '' : '\r\n'}`

/** RFC figures indent continuation lines for layout: one fold, no extra blanks. */
export const unindent = (s: string): string => s.replace(/\n[ \t]+/g, '\n ')

export const ical = (...lines: string[]): Uint8Array =>
  enc(crlf(['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...lines, 'END:VCALENDAR'].join('\n')))

export const vevent = (...lines: string[]): Uint8Array =>
  ical('BEGIN:VEVENT', 'UID:u1', 'DTSTAMP:20240101T000000Z', ...lines, 'END:VEVENT')

export const vcard = (version: '3.0' | '4.0', ...lines: string[]): Uint8Array =>
  enc(crlf(['BEGIN:VCARD', `VERSION:${version}`, ...lines, 'END:VCARD'].join('\n')))

/** Order-insensitive equality for jCal/jCard trees: properties and components compared as sorted lists. */
export function sameTree(a: unknown, b: unknown): boolean {
  return deepEqual(normal(a), normal(b))
}

function normal(v: unknown): unknown {
  if (!Array.isArray(v)) return v
  const items = v.map(normal)
  return items.every((x) => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'object')
    ? [...items].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))
    : items
}

export { deepEqual }

export type Obj = Record<string, unknown>

/** §1.3.2: implicit braces, `"...": ""` members and trailing commas. */
export function exampleJSON(text: string): Obj {
  const cleaned = text
    .split('\n')
    .filter((l) => !/^\s*\.\.\.\s*,?$/.test(l))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1')
  try {
    return JSON.parse(cleaned) as Obj
  } catch {
    return JSON.parse(`{${cleaned}}`) as Obj
  }
}

const DEFAULTS: Readonly<Record<string, unknown>> = {
  showWithoutTime: false,
  duration: 'PT0S',
  sequence: 0,
  priority: 0,
  freeBusyStatus: 'busy',
  privacy: 'public',
  status: 'confirmed',
  relativeTo: 'start',
  isOwner: false,
  expectReply: false,
  interval: 1,
  rscale: 'gregorian',
  skip: 'omit',
  firstDayOfWeek: 'mo',
}
/** §1.3.3: keys of these maps are illustrative unless JSID sets them. */
const ID_MAPS = new Set(['participants', 'alerts', 'locations', 'links', 'virtualLocations'])

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Every member `expected` shows is in `actual`; a default may be missing. Returns the first difference. */
export function contains(expected: unknown, actual: unknown, where = ''): string | null {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length)
      return `${where}: ${JSON.stringify(actual)} for ${JSON.stringify(expected)}`
    const left = [...actual]
    for (const e of expected) {
      const i = left.findIndex((a) => contains(e, a) === null)
      if (i < 0) return `${where}: no match for ${JSON.stringify(e)} in ${JSON.stringify(actual)}`
      left.splice(i, 1)
    }
    return null
  }
  if (!isObj(expected))
    return expected === actual ? null : `${where}: ${JSON.stringify(actual)} for ${JSON.stringify(expected)}`
  if (!isObj(actual)) return `${where}: ${JSON.stringify(actual)} for an object`
  const idMap = ID_MAPS.has(where.split('/').at(-1) ?? '')
  for (const [k, v] of Object.entries(expected)) {
    if (k === '...') continue
    if (idMap && !(k in actual)) {
      const match = Object.values(actual).some((a) => contains(v, a, `${where}/*`) === null)
      if (!match) return `${where}/${k}: none of ${JSON.stringify(actual)} matches ${JSON.stringify(v)}`
      continue
    }
    if (!(k in actual)) {
      if (k === '@type' || DEFAULTS[k] === v) continue
      return `${where}/${k}: missing (${JSON.stringify(v)})`
    }
    const d = contains(v, actual[k], `${where}/${k}`)
    if (d) return d
  }
  return null
}
