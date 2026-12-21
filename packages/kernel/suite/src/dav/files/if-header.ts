import { type ParsedEtag, parseEtag } from '#files'
import { DavError } from '../http.ts'

/** One condition of an `If` list (RFC 4918 §10.4.2). */
export type IfCondition =
  | { readonly not: boolean; readonly token: string }
  | { readonly not: boolean; readonly etag: ParsedEtag }

export interface IfList {
  /** The resource the list is about; null: the request URL. */
  readonly tag: string | null
  readonly conditions: readonly IfCondition[]
}

/** The state of a resource an `If` list is judged against; null for one that does not exist. */
export interface IfResource {
  /** Tokens of the locks covering it. */
  readonly tokens: readonly string[]
  /** The strong entity tag, unquoted; null for a directory. */
  readonly etag: string | null
}

const NO_LOCK = 'DAV:no-lock'

class Scanner {
  i = 0
  readonly text: string
  constructor(text: string) {
    this.text = text
  }

  skipSpace(): void {
    while (this.i < this.text.length && ' \t\r\n'.includes(this.text[this.i] as string)) this.i++
  }

  get done(): boolean {
    this.skipSpace()
    return this.i >= this.text.length
  }

  peek(): string {
    this.skipSpace()
    return this.text[this.i] ?? ''
  }

  /** `<...>` as its inside. */
  angle(): string {
    this.skipSpace()
    if (this.text[this.i] !== '<') throw new DavError(400)
    const end = this.text.indexOf('>', this.i)
    if (end < 0) throw new DavError(400)
    const inside = this.text.slice(this.i + 1, end)
    this.i = end + 1
    return inside
  }

  /** `[entity-tag]`; the tag is quoted, so a `]` inside it does not end the bracket. */
  entityTag(): ParsedEtag {
    this.i++
    const start = this.i
    let quoted = false
    while (this.i < this.text.length && (quoted || this.text[this.i] !== ']')) {
      if (this.text[this.i] === '"') quoted = !quoted
      this.i++
    }
    if (this.i >= this.text.length) throw new DavError(400)
    const tag = parseEtag(this.text.slice(start, this.i))
    this.i++
    if (tag === null) throw new DavError(400)
    return tag
  }

  keywordNot(): boolean {
    this.skipSpace()
    if (this.text.slice(this.i, this.i + 3).toLowerCase() !== 'not') return false
    this.i += 3
    return true
  }
}

function parseList(s: Scanner): readonly IfCondition[] {
  s.i++
  const conditions: IfCondition[] = []
  for (;;) {
    const c = s.peek()
    if (c === ')') {
      s.i++
      break
    }
    const not = s.keywordNot()
    const next = s.peek()
    if (next === '<') conditions.push({ not, token: s.angle() })
    else if (next === '[') conditions.push({ not, etag: s.entityTag() })
    else throw new DavError(400)
  }
  if (conditions.length === 0) throw new DavError(400)
  return conditions
}

/**
 * The lists of an `If` header (RFC 4918 §10.4.2): untagged lists or tagged lists, not both. A header that does not
 * parse is a 400.
 */
export function parseIf(header: string): readonly IfList[] {
  const s = new Scanner(header)
  const lists: IfList[] = []
  let tagged: boolean | null = null
  while (!s.done) {
    const isTag = s.peek() === '<'
    if (tagged !== null && tagged !== isTag) throw new DavError(400)
    tagged = isTag
    const tag = isTag ? s.angle() : null
    if (s.peek() !== '(') throw new DavError(400)
    do lists.push({ tag, conditions: parseList(s) })
    while (isTag && s.peek() === '(')
  }
  if (lists.length === 0) throw new DavError(400)
  return lists
}

function holds(c: IfCondition, resource: IfResource | null): boolean {
  let value: boolean
  if ('token' in c) value = c.token !== NO_LOCK && resource !== null && resource.tokens.includes(c.token)
  else value = resource !== null && resource.etag !== null && !c.etag.weak && c.etag.value === resource.etag
  return value !== c.not
}

/**
 * RFC 4918 §10.4.3: conditions of a list are ANDed, lists ORed. `lookup` gives the state of a tag's resource (null tag:
 * the request URL). `tokens` are the state tokens of the true lists' positive conditions, which the request presents
 * to the lock checks.
 */
export async function evaluateIf(
  lists: readonly IfList[],
  lookup: (tag: string | null) => Promise<IfResource | null>,
): Promise<{ readonly ok: boolean; readonly tokens: readonly string[] }> {
  const tokens: string[] = []
  let ok = false
  for (const list of lists) {
    const resource = await lookup(list.tag)
    if (!list.conditions.every((c) => holds(c, resource))) continue
    ok = true
    for (const c of list.conditions) if ('token' in c && !c.not && c.token !== NO_LOCK) tokens.push(c.token)
  }
  return { ok, tokens }
}
