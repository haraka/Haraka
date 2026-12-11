const ATTR_CHAR = new Uint8Array(128)
for (const ch of "!#$%&'+.^_`{|}~-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")
  ATTR_CHAR[ch.charCodeAt(0)] = 1

const isAttrChar = (c: number) => c < 128 && ATTR_CHAR[c] === 1
const isDigit = (c: number) => c >= 0x30 && c <= 0x39
const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch)

interface Rfc2231Param {
  readonly attribute: string
  readonly section: string
  readonly value: string
}

/**
 * Every `attribute*[N][*]=value` anywhere in `str` (haraka-email-message `rfc2231.js`, MIT). Forward-only, so linear in
 * the input: the regex it replaced was quadratic (GHSA-6f4j-gpc2-6p2g).
 */
function* tokenize(str: string): Generator<Rfc2231Param> {
  const n = str.length
  let i = 0
  while (i < n) {
    const nameStart = i
    while (i < n && isAttrChar(str.charCodeAt(i))) i++
    if (i <= nameStart || i >= n || str[i] !== '*') {
      if (i === nameStart) i++
      continue
    }
    const attribute = str.slice(nameStart, i)
    i++
    const sectionStart = i
    while (i < n && isDigit(str.charCodeAt(i))) i++
    const section = i > sectionStart ? str.slice(sectionStart, i) : '0'
    if (str[i] === '*') i++
    if (str[i] !== '=') continue
    i++
    let value: string | undefined
    let j = i
    while (isSpace(str[j])) j++
    if (str[j] === '"') {
      let k = j + 1
      while (k < n && str[k] !== '"') k += str[k] === '\\' ? 2 : 1
      if (k < n) {
        value = str.slice(j + 1, k)
        i = k + 1
        if (str[i] === ';') i++
      }
    }
    if (value === undefined) {
      const valueStart = i
      while (i < n && !isSpace(str[i])) i++
      value = str.slice(valueStart, i)
      if (value.endsWith(';')) value = value.slice(0, -1)
    }
    yield { attribute, section, value }
  }
}

/** v3 `try_convert`: the text's UTF-8 bytes read in `charset`; an unknown charset leaves the text. */
function convert(text: string, charset: string): string {
  try {
    return new TextDecoder(charset).decode(Buffer.from(text))
  } catch {
    return text
  }
}

/**
 * v3 `Header.decode_header`'s RFC 2231 step (haraka-email-message `_decode_rfc2231`): each parameter's sections are
 * merged, percent-decoded as UTF-8 and appended as ` name="value";`. As in v3, a section in another language than the
 * one before it is skipped, and the last charset seen applies to every parameter.
 */
export function appendRfc2231(value: string): string {
  if (!value.includes('*') || !value.includes('=')) return value
  const sections = new Map<string, string>()
  const names = new Set<string>()
  let key = ''
  let charset = ''
  let lang = ''
  for (const { attribute, section, value: raw } of tokenize(value)) {
    let text = raw
    const q1 = raw.indexOf("'")
    const q2 = q1 < 0 ? -1 : raw.indexOf("'", q1 + 1)
    if (q2 >= 0) {
      if (attribute === key && raw.slice(q1 + 1, q2) !== lang) continue
      charset = raw.slice(0, q1)
      lang = raw.slice(q1 + 1, q2)
      text = raw.slice(q2 + 1)
    } else if (attribute !== key) {
      charset = ''
      lang = ''
    }
    key = attribute
    names.add(attribute)
    sections.set(`${attribute}*${section}`, text)
  }
  let out = value
  for (const name of names) {
    let merged = ''
    for (let i = 0, s = sections.get(`${name}*0`); s !== undefined; s = sections.get(`${name}*${++i}`)) merged += s
    try {
      merged = decodeURIComponent(merged)
    } catch {}
    if (charset) merged = convert(merged, charset)
    out += ` ${name}="${merged}";`
  }
  return out
}
