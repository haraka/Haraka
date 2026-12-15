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
}

/**
 * The resinfos of an Authentication-Results value, after the authserv-id. Comments are dropped and a quoted string is
 * only ever part of a value: text a sender controls (a DKIM selector or identity, a reason) never reads as a result.
 * Spaces around `=` and `.` (CFWS) are not read; this parses fields this server writes.
 */
export function resinfos(value: string): ResInfo[] {
  const segments: Token[][] = [[]]
  let token: Token = { text: '', eq: -1 }
  let started = false
  const end = () => {
    if (started) (segments.at(-1) as Token[]).push(token)
    token = { text: '', eq: -1 }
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
      for (i++; i < value.length && value[i] !== '"'; i++)
        token.text += value[i] === '\\' ? (value[++i] ?? '') : value[i]
    } else if (c === ';') {
      end()
      segments.push([])
    } else if (/\s/.test(c)) end()
    else {
      if (c === '=' && token.eq < 0) token.eq = token.text.length
      token.text += c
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
 * Whether the first Authentication-Results field (the one this server prepended; it removes forged ones with its own
 * authserv-id, and `clean_auth_results` renames the rest) says the From domain is authenticated: DMARC pass for that
 * header.from, or a DKIM pass for that domain (RFC 6047 §5).
 */
export function alignedFrom(header: string, fromDomain: string): boolean {
  return alignedField(/^Authentication-Results:([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/im.exec(header)?.[1] ?? '', fromDomain)
}

/** Whether one Authentication-Results field value says `fromDomain` is authenticated, as `alignedFrom` reads it. */
export function alignedField(value: string, fromDomain: string): boolean {
  const domain = fromDomain.toLowerCase()
  return resinfos(value.replace(/\r?\n[ \t]+/g, ' ')).some(
    (r) =>
      r.result === 'pass' &&
      ((r.method === 'dmarc' && r.props.get('header.from')?.toLowerCase() === domain) ||
        (r.method === 'dkim' && r.props.get('header.d')?.toLowerCase() === domain)),
  )
}
