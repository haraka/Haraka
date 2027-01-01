import { addressKey } from 'haraka/idna/display'

/** One resinfo of an Authentication-Results field (RFC 8601 §2.2). */
export interface ResInfo {
  readonly method: string
  readonly result: string
  /** `ptype.property` (and `reason`) to value, keys lower-cased. */
  readonly props: ReadonlyMap<string, string>
}

interface Token {
  text: string
  /** Where the first `=` outside a quoted string is; -1 when none. */
  eq: number
  /** Ends with an `=` outside a quoted string: the value follows, after any CFWS. */
  open: boolean
}

/**
 * The resinfos of an Authentication-Results value, after the authserv-id. Comments are dropped and a quoted string is
 * only ever part of a value: text a sender controls (a DKIM selector or identity, a reason) never reads as a result.
 * Spaces and comments around `=` are read (RFC 8601 §2.2); those around `.` are not.
 */
export function resinfos(value: string): ResInfo[] {
  const segments: Token[][] = [[]]
  let token: Token = { text: '', eq: -1, open: false }
  let started = false
  const end = () => {
    const segment = segments.at(-1) as Token[]
    const prev = segment.at(-1)
    if (started && prev !== undefined && (prev.open || token.eq === 0)) {
      if (prev.eq < 0) prev.eq = prev.text.length
      prev.text += token.text
      prev.open = token.open
    } else if (started) segment.push(token)
    token = { text: '', eq: -1, open: false }
    started = false
  }
  for (let i = 0; i < value.length; i++) {
    const c = value[i] as string
    if (c === '(') {
      end()
      for (let depth = 1; depth > 0 && ++i < value.length; ) {
        const d = value[i]
        if (d === '\\') i++
        else if (d === '(') depth++
        else if (d === ')') depth--
      }
    } else if (c === '"') {
      started = true
      token.open = false
      for (i++; i < value.length && value[i] !== '"'; i++)
        token.text += value[i] === '\\' ? (value[++i] ?? '') : value[i]
    } else if (c === ';') {
      end()
      segments.push([])
    } else if (/\s/.test(c)) end()
    else {
      if (c === '=' && token.eq < 0) token.eq = token.text.length
      token.text += c
      token.open = c === '='
      started = true
    }
  }
  end()
  const out: ResInfo[] = []
  for (const [first, ...rest] of segments.slice(1)) {
    if (!first || first.eq <= 0) continue
    const props = new Map<string, string>()
    for (const t of rest) if (t.eq > 0) props.set(t.text.slice(0, t.eq).toLowerCase(), t.text.slice(t.eq + 1))
    out.push({
      method: (first.text.slice(0, first.eq).split('/')[0] as string).toLowerCase(),
      result: first.text.slice(first.eq + 1).toLowerCase(),
      props,
    })
  }
  return out
}

/**
 * Whether an Authentication-Results value says the From domain is authenticated: DMARC pass for that header.from, or a
 * DKIM pass for that domain (RFC 6047 §5).
 */
export function authenticates(value: string, fromDomain: string): boolean {
  const domain = addressKey(fromDomain)
  return resinfos(value.replace(/\r?\n[ \t]+/g, ' ')).some(
    (r) =>
      r.result === 'pass' &&
      ((r.method === 'dmarc' && addressKey(r.props.get('header.from') ?? '') === domain) ||
        (r.method === 'dkim' && addressKey(r.props.get('header.d') ?? '') === domain)),
  )
}
