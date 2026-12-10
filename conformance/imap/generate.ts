import { Generator, type Grammar, grammar, type Override, prng } from '../../tools/imap-corpus/abnf.ts'

/** RFC 9051 §9 only, from its text. */
function section9(rfc9051: string): string {
  const start = rfc9051.indexOf('9.  Formal Syntax', rfc9051.indexOf('9.  Formal Syntax') + 10)
  return rfc9051.slice(start, rfc9051.indexOf('10.  Author', start))
}

export function rfc9051Grammar(rfcText: string): Grammar {
  return grammar([section9(rfcText)]).rules
}

/** Extensions whose `=/` rules extend RFC 9051's: the Must and Should tiers with command syntax (08 §2). */
export const EXTENSION_RFCS = [
  2971, 3502, 4314, 4978, 5032, 5256, 5267, 5464, 5957, 6154, 7162, 8474, 8508, 8514, 8970, 9208, 9394, 9590, 9698,
]

/**
 * What the extension RFCs define but never hook into `command`: RFC 5256 and RFC 9208 name their commands without an
 * `=/` on command-select/command-auth, and RFC 2971 uses RFC 2060's BNF.
 */
const GLUE = `
   command-select =/ sort / thread
   command-auth =/ getquota / getquotaroot / setquota
   command-any =/ id
   id = "ID" SP ("(" [string SP nstring *(SP string SP nstring)] ")" / nil)
`

/** RFC 9051 plus the extension RFCs' rules (full texts; rule extraction skips the prose). */
export function imapGrammar(rfc9051: string, extensions: readonly string[]): Grammar {
  const rules = grammar([section9(rfc9051), ...extensions, ...(extensions.length ? [GLUE] : [])]).rules
  // RFC 5256 still says `set` and `WSP` (RFC 2060 / RFC 5234 names)
  rules.set('set', { k: 'rule', name: 'sequence-set' })
  rules.set('wsp', { k: 'str', v: ' ' })
  return rules
}

const pick = (g: Generator, s: string): string => s[g.random.int(0, s.length - 1)] as string
const oneOf = (g: Generator, xs: readonly string[]): string => xs[g.random.int(0, xs.length - 1)] as string
const ATOM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!#$&'+,-./:;<=>?@^_`|~"
const TAG = ATOM.replace('+', '')
const TEXT = `${ATOM} (){%*]`
const UTF8 = ['é', 'ß', '日', '😀', 'ж']
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const pad = (n: number, w = 2) => String(n).padStart(w, '0')
const repeat = (g: Generator, min: number, max: number, f: () => string) => {
  let out = ''
  for (let i = g.random.int(min, max); i > 0; i--) out += f()
  return out
}

/**
 * Generators for prose rules, for values that must agree (a literal's size with its bytes) and for semantic
 * constraints the ABNF does not state (real calendar dates, no unregistered extension options). With these, every
 * generated command is one a correct server must accept.
 */
export const commandOverrides: Record<string, Override> = {
  sp: () => ' ',
  crlf: () => '\r\n',
  dquote: () => '"',
  alpha: (g) => pick(g, 'abcXYZ'),
  digit: (g) => pick(g, '0123456789'),
  'atom-char': (g) => pick(g, ATOM),
  'text-char': (g) => pick(g, TEXT),
  'utf8-char': (g) => (g.random.int(0, 3) ? pick(g, ATOM) : (UTF8[g.random.int(0, UTF8.length - 1)] as string)),
  'quoted-char': (g) => {
    const r = g.random.int(0, 9)
    if (r === 0) return pick(g, '"\\').replace(/^/, '\\')
    if (r === 1) return UTF8[g.random.int(0, UTF8.length - 1)] as string
    return pick(g, TEXT)
  },
  tag: (g) => repeat(g, 1, 6, () => pick(g, TAG)),
  literal: (g) => {
    const body = repeat(g, 0, 12, () => pick(g, `${TEXT}"\\\r\n`))
    return `{${Buffer.byteLength(body)}+}\r\n${body}`
  },
  literal8: (g) => {
    const body = repeat(g, 0, 12, () => pick(g, `${ATOM}\0\r\n`))
    return `~{${Buffer.byteLength(body)}+}\r\n${body}`
  },
  'date-day': (g) => String(g.random.int(1, 28)),
  'date-day-fixed': (g) => String(g.random.int(1, 28)).padStart(2, g.random.int(0, 1) ? ' ' : '0'),
  'date-year': (g) => String(g.random.int(1970, 2037)),
  time: (g) => `${pad(g.random.int(0, 23))}:${pad(g.random.int(0, 59))}:${pad(g.random.int(0, 59))}`,
  zone: (g) => `${pick(g, '+-')}${pad(g.random.int(0, 14))}${pick(g, '03')}0`,
  base64: (g) => repeat(g, 0, 4, () => repeat(g, 4, 4, () => pick(g, B64))) + oneOf(g, ['', 'AA==', 'AAA=']),
  idle: () => 'IDLE',
  // RFC 9051's `sequence-set =/ seq-last-command` also derives `1,$`; RFC 5182 §2.1 combines "$" with other numbers
  // only through OR, and the parser follows that
  'sequence-set': (g) =>
    g.random.int(0, 9)
      ? repeat(g, 1, 4, () => `,${g.rule(g.random.int(0, 1) ? 'seq-number' : 'seq-range')}`).slice(1)
      : '$',
  // RFC 4959 §3: an empty initial response is sent as "=", never as an empty token
  'initial-resp': (g) => (g.random.int(0, 3) ? `${g.rule('base64')}` || '=' : '='),
  authenticate: (g) => `AUTHENTICATE ${g.rule('auth-type')}${g.random.int(0, 1) ? ` ${g.rule('initial-resp')}` : ''}`,
  'option-extension': () => 'SUBSCRIBED',
  'thread-alg-ext': () => 'REFERENCES',
  // flag-extension is ABNF-valid in STORE/APPEND, but an unknown system flag is refused, as Dovecot does
  'flag-extension': (g) => oneOf(g, ['\\Seen', '\\Answered', '\\Flagged', '\\Deleted', '\\Draft']),
  // RFC 5464 getmetadata-option is generic tagged-ext syntax; MAXSIZE and DEPTH are the options, each at most once
  'getmetadata-options': (g) => {
    const options = [`MAXSIZE ${g.random.int(0, 99999)}`, `DEPTH ${oneOf(g, ['0', '1', 'infinity'])}`]
    return `(${g.random.int(0, 2) ? oneOf(g, options) : options.join(' ')})`
  },
  'search-ret-opt-ext': () => 'MIN',
  charset: (g) => oneOf(g, ['UTF-8', '"US-ASCII"', 'utf-8']),
  number: (g) => String(g.random.int(0, 1) ? g.random.int(0, 99) : g.random.int(0, 2 ** 32 - 1)),
  'nz-number': (g) => String(g.random.int(0, 1) ? g.random.int(1, 99) : g.random.int(1, 2 ** 32 - 1)),
  number64: (g) => String(g.random.int(0, 2 ** 40)),
  'nz-number64': (g) => String(g.random.int(1, 2 ** 40)),
}

export interface CommandGenerator {
  /** One valid command line (with any literals), CRLF-terminated. */
  next(): string
}

export function commandGenerator(rules: Grammar, seed: number): CommandGenerator {
  const g = new Generator(rules, prng(seed), commandOverrides, 10)
  return { next: () => g.rule('command') }
}

/** Mutations for the robustness half of the fuzz oracle: the parser must answer, never throw, hang or blow up. */
export function mutate(input: string, seed: number): string {
  const r = prng(seed)
  let s = input
  for (let n = r.int(1, 4); n > 0; n--) {
    const at = r.int(0, Math.max(0, s.length - 1))
    switch (r.int(0, 6)) {
      case 0:
        s = s.slice(0, at) + s.slice(at + 1)
        break
      case 1:
        s = s.slice(0, at) + String.fromCharCode(r.int(0, 255)) + s.slice(at)
        break
      case 2:
        s = s.slice(0, at) + s.slice(at, at + r.int(1, 20)).repeat(r.int(2, 50)) + s.slice(at)
        break
      case 3:
        s = s.slice(0, at) + '('.repeat(r.int(1, 100)) + s.slice(at)
        break
      case 4:
        s = s.slice(0, at) + pickToken(r.int(0, TOKENS.length - 1)) + s.slice(at)
        break
      case 5:
        s = s.slice(0, at)
        break
      default:
        s = s.slice(0, at) + s.slice(at).toUpperCase()
    }
  }
  return s.endsWith('\r\n') ? s : `${s}\r\n`
}

const TOKENS = [
  '{5}\r\n',
  '{99999999+}\r\n',
  '~{3}\r\n',
  '"',
  '\\',
  ' NIL',
  ' $',
  ' *',
  ':',
  ',',
  ')',
  ' UID',
  '\r\n',
  '\0',
  ']',
  '[',
]
const pickToken = (i: number): string => TOKENS[i] as string
