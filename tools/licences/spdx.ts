/**
 * A small SPDX licence-expression evaluator: `OR` passes when either side is allowed, `AND` when both are.
 * `X WITH exception` is judged on X: exceptions only add permissions.
 */
type Token = '(' | ')' | 'AND' | 'OR' | 'WITH' | { id: string }

function tokenise(expression: string): Token[] {
  const out: Token[] = []
  for (const raw of expression
    .replace(/([()])/g, ' $1 ')
    .split(/\s+/)
    .filter(Boolean)) {
    const upper = raw.toUpperCase()
    if (raw === '(' || raw === ')') out.push(raw)
    else if (upper === 'AND' || upper === 'OR' || upper === 'WITH') out.push(upper)
    else out.push({ id: raw })
  }
  return out
}

export class SpdxError extends Error {}

export function satisfies(expression: string, allowed: (id: string) => boolean): boolean {
  const tokens = tokenise(expression)
  let pos = 0
  const peek = () => tokens[pos]
  const fail = (what: string): never => {
    throw new SpdxError(`invalid SPDX expression "${expression}": ${what}`)
  }

  const primary = (): boolean => {
    const t = tokens[pos++]
    if (t === '(') {
      const value = or()
      if (tokens[pos++] !== ')') fail('missing )')
      return value
    }
    if (t === undefined || typeof t === 'string') return fail(`unexpected ${t ?? 'end'}`)
    if (peek() === 'WITH') {
      pos++
      const exception = tokens[pos++]
      if (exception === undefined || typeof exception === 'string') fail('WITH needs an exception id')
    }
    return allowed(t.id.replace(/\+$/, ''))
  }
  const and = (): boolean => {
    let value = primary()
    while (peek() === 'AND') {
      pos++
      value = primary() && value
    }
    return value
  }
  const or = (): boolean => {
    let value = and()
    while (peek() === 'OR') {
      pos++
      value = and() || value
    }
    return value
  }

  const value = or()
  if (pos !== tokens.length) fail(`unexpected ${JSON.stringify(tokens[pos])}`)
  return value
}
