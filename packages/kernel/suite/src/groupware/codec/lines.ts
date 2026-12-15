import { GroupwareError, type InvalidDataReason } from '../errors.ts'

export const invalid = (reason: InvalidDataReason, message: string): GroupwareError =>
  new GroupwareError('GW_INVALID_DATA', message, { reason })

const CR = 0x0d
const LF = 0x0a
const isWsp = (b: number | undefined) => b === 0x20 || b === 0x09

/**
 * Removes line folds (RFC 5545 §3.1, RFC 6350 §3.2) before decoding, so a fold a client placed inside a multi-octet
 * UTF-8 sequence still decodes. Accepts CRLF, bare LF and bare CR as the line break.
 */
export function unfoldBytes(bytes: Uint8Array): Uint8Array {
  const len = bytes.length
  // Fast scan: if no line break is followed by SP/HTAB, return the input slice with zero copy.
  let firstFold = -1
  for (let i = 0; i < len - 1; i++) {
    const b = bytes[i] as number
    if ((b === CR && bytes[i + 1] === LF && isWsp(bytes[i + 2])) || ((b === LF || b === CR) && isWsp(bytes[i + 1]))) {
      firstFold = i
      break
    }
  }
  if (firstFold < 0) return bytes
  const out = new Uint8Array(len)
  out.set(bytes.subarray(0, firstFold), 0)
  let n = firstFold
  for (let i = firstFold; i < len; i++) {
    const b = bytes[i] as number
    if (b === CR && bytes[i + 1] === LF && isWsp(bytes[i + 2])) {
      i += 2
      continue
    }
    if ((b === LF || b === CR) && isWsp(bytes[i + 1])) {
      i += 1
      continue
    }
    out[n++] = b
  }
  return out.subarray(0, n)
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })
const latin1 = new TextDecoder('latin1')

/** UTF-8 (a BOM is dropped); input that is not valid UTF-8 is read as Windows-1252, which some vCard exporters write. */
export function decodeText(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes)
  } catch {
    return latin1.decode(bytes)
  }
}

export interface RawParam {
  /** Lower case. */
  readonly name: string
  /** Unquoted and RFC 6868-decoded; empty for a vCard 2.1-style bare parameter (`TEL;CELL:`). */
  readonly values: readonly string[]
}

export interface ContentLine {
  /** vCard property group, as written. */
  readonly group: string | null
  /** Upper case. */
  readonly name: string
  readonly params: readonly RawParam[]
  readonly value: string
  /** 1-based, after unfolding. */
  readonly line: number
}

// RFC 5545 §3.1 CONTROL and RFC 6350 §3.3 VALUE-CHAR: every control character but HTAB is outside both grammars
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/
// Same set excluding CR/LF so contentLines() can validate a whole unfolded buffer in one C++ scan.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_IN_DOC = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/

/** Logical lines, blank lines dropped. */
export function contentLines(bytes: Uint8Array): ContentLine[] {
  const text = decodeText(unfoldBytes(bytes))
  const checkControl = CONTROL_IN_DOC.test(text)
  const out: ContentLine[] = []
  let line = 0
  for (const raw of text.split(/\r\n|\n|\r/)) {
    line++
    if (raw.trim() === '') continue
    out.push(parseLine(raw, line, checkControl))
  }
  return out
}

const NAME = /^(?:([A-Za-z0-9-]+)\.)?([A-Za-z0-9-]+)/
/** Sticky: matched at `lastIndex`, so a line with many parameters is read without copying its rest per parameter. */
const PARAM_NAME = /[A-Za-z0-9-]+/y

/** RFC 6868: ^n newline, ^' DQUOTE, ^^ caret; any other ^ stays. */
export const decodeCaret = (s: string): string =>
  s.includes('^') ? s.replace(/\^([n'^])/g, (_, c: string) => (c === 'n' ? '\n' : c === "'" ? '"' : '^')) : s

const HAS_CARET_SPECIAL = /[\^\n"]/
export const encodeCaret = (s: string): string =>
  HAS_CARET_SPECIAL.test(s) ? s.replace(/[\^\n"]/g, (c) => (c === '^' ? '^^' : c === '\n' ? '^n' : "^'")) : s

export function parseContentLine(raw: string, line: number): ContentLine {
  return parseLine(raw, line, true)
}

function parseLine(raw: string, line: number, checkControl: boolean): ContentLine {
  if (checkControl && CONTROL.test(raw)) throw invalid('syntax', `line ${line}: control character`)
  const m = NAME.exec(raw)
  if (!m) throw invalid('syntax', `line ${line}: no property name`)
  const group = m[1] ?? null
  const name = (m[2] as string).toUpperCase()
  const params: RawParam[] = []
  let i = m[0].length
  const len = raw.length
  while (i < len && raw.charCodeAt(i) === 0x3b) {
    i++
    PARAM_NAME.lastIndex = i
    const pm = PARAM_NAME.exec(raw)
    if (!pm) throw invalid('syntax', `line ${line}: bad parameter in ${name}`)
    const pname = pm[0].toLowerCase()
    i += pm[0].length
    if (raw.charCodeAt(i) !== 0x3d) {
      params.push({ name: pname, values: [] })
      continue
    }
    i++
    const values: string[] = []
    for (;;) {
      if (raw.charCodeAt(i) === 0x22) {
        const end = raw.indexOf('"', i + 1)
        if (end < 0) throw invalid('syntax', `line ${line}: unterminated quote in ${name}`)
        values.push(decodeCaret(raw.slice(i + 1, end)))
        i = end + 1
      } else {
        let j = i
        while (j < len) {
          const c = raw.charCodeAt(j)
          if (c === 0x3b || c === 0x3a || c === 0x2c || c === 0x22) break
          j++
        }
        values.push(decodeCaret(raw.slice(i, j)))
        i = j
      }
      if (raw.charCodeAt(i) !== 0x2c) break
      i++
    }
    params.push({ name: pname, values })
  }
  if (raw.charCodeAt(i) !== 0x3a) throw invalid('syntax', `line ${line}: expected ':' in ${name}`)
  return { group, name, params, value: raw.slice(i + 1), line }
}

const NEEDS_QUOTES = /[:;,]/

/** iana-token and x-name (RFC 5545 §3.1, RFC 6350 §3.3): any other character in a name changes how the line parses. */
const TOKEN = /^[A-Za-z0-9-]+$/

/** A property, parameter, component or group name to write; names from JMAP clients are not checked before. */
export function checkName(name: string): string {
  if (!TOKEN.test(name)) throw invalid('syntax', `bad name ${JSON.stringify(name)}`)
  return name
}

/** A property name to write, upper-cased; BEGIN and END would open or close a component. */
export function propertyName(name: string): string {
  const upper = checkName(name).toUpperCase()
  if (upper === 'BEGIN' || upper === 'END') throw invalid('syntax', `${upper} is not a property`)
  return upper
}

/** One parameter value: caret-encoded, quoted when it holds `:`, `;` or `,` (RFC 5545 §3.2, RFC 6868). */
export const formatParamValue = (v: string): string => {
  const enc = encodeCaret(v)
  return NEEDS_QUOTES.test(enc) ? `"${enc}"` : enc
}

const encoder = new TextEncoder()

/**
 * Folds at 75 octets without splitting a UTF-8 sequence; every line ends in CRLF. Every content line is written
 * through here, so a line break or control character that escaped encoding (a URI, a parameter, an unknown value)
 * is refused: it would start a property of its own.
 */
export function foldLine(line: string): string {
  if (CONTROL.test(line)) throw invalid('syntax', 'control character in a content line')
  // Any UTF-16 code unit encodes to at most 3 UTF-8 bytes; check byte length before allocating a Uint8Array.
  if (line.length <= 25 || (line.length <= 75 && Buffer.byteLength(line, 'utf8') <= 75)) return `${line}\r\n`
  const bytes = encoder.encode(line)
  const parts: string[] = []
  let start = 0
  let limit = 75
  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length)
    while (end < bytes.length && ((bytes[end] as number) & 0xc0) === 0x80) end--
    parts.push(utf8.decode(bytes.subarray(start, end)))
    start = end
    limit = 74
  }
  return `${parts.join('\r\n ')}\r\n`
}
