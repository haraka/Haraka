/**
 * A Handlebars-compatible template interpreter: the subset Amazon SES and KumoMTA templates use, walked as a tree and
 * never compiled to JavaScript, so a template cannot run code. Supported: `{{path}}` (HTML-escaped when `escape` is
 * set), `{{{path}}}` and `{{&path}}` (raw), nested and `../` paths, `this`, `@index` `@key` `@first` `@last` `@root`,
 * `{{#if}}` `{{#unless}}` `{{#each}}` `{{#with}}` with `{{else}}` and `{{else if …}}` chains, mustache-style sections
 * (`{{#list}}`, `{{^list}}`), comments, `\{{` escapes, `~` whitespace control and Handlebars' standalone-line rules.
 * Helpers, partials, literals and block parameters are refused at parse time.
 *
 * Lookups read own properties only (as Handlebars ≥ 4.6 does by default): `{{constructor}}` or `{{__proto__}}` find
 * nothing.
 */

export class TemplateError extends Error {}

export interface TemplateLimits {
  /** Characters one render may produce. */
  readonly maxOutput: number
  /** `#each` iterations one render may run, over every loop. */
  readonly maxIterations: number
  /** Block nesting in the template, and array nesting printed as a value. */
  readonly maxDepth: number
}

export const DEFAULT_LIMITS: TemplateLimits = { maxOutput: 1 << 20, maxIterations: 10_000, maxDepth: 32 }

interface PathExpr {
  /** `@index`, `@root.x`. */
  readonly data: boolean
  /** How many `../` steps up the context stack. */
  readonly up: number
  readonly parts: readonly string[]
}

type Node =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'value'; readonly path: PathExpr; readonly raw: boolean }
  | {
      readonly kind: 'block'
      readonly helper: 'if' | 'unless' | 'each' | 'with' | 'section' | 'inverted'
      readonly path: PathExpr
      readonly body: readonly Node[]
      readonly inverse: readonly Node[]
    }

export interface Template {
  readonly nodes: readonly Node[]
}

type TagType = 'value' | 'raw' | 'open' | 'invert' | 'close' | 'else' | 'comment'

interface Tag {
  readonly kind: 'tag'
  readonly type: TagType
  readonly body: string
  readonly stripLeft: boolean
  readonly stripRight: boolean
  readonly at: number
}

interface Text {
  readonly kind: 'text'
  text: string
  readonly original: string
}

type Token = Tag | Text

const fail = (message: string, at?: number): never => {
  throw new TemplateError(at === undefined ? message : `${message} at offset ${at}`)
}

/** Splits the source into text and tags; `\{{` is a literal `{{`. */
function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let text = ''
  let i = 0
  const pushText = () => {
    if (text) tokens.push({ kind: 'text', text, original: text })
    text = ''
  }
  while (i < source.length) {
    const open = source.indexOf('{{', i)
    if (open < 0) {
      text += source.slice(i)
      break
    }
    if (open > 0 && source[open - 1] === '\\') {
      // `\\{{` is a literal backslash before a real tag
      if (open > 1 && source[open - 2] === '\\') text += source.slice(i, open - 1)
      else {
        text += `${source.slice(i, open - 1)}{{`
        i = open + 2
        continue
      }
    } else text += source.slice(i, open)
    pushText()
    let j = open + 2
    let stripLeft = false
    if (source[j] === '~') {
      stripLeft = true
      j++
    }
    let type: TagType = 'value'
    if (source[j] === '{') {
      type = 'raw'
      j++
    } else {
      const sigil = source[j]
      if (sigil === '!') type = 'comment'
      else if (sigil === '#') type = 'open'
      else if (sigil === '^') type = 'invert'
      else if (sigil === '/') type = 'close'
      else if (sigil === '&') type = 'raw'
      else if (sigil === '>') fail('partials are not supported', open)
      if (type !== 'value' && type !== 'comment') j++
    }
    const closer =
      type === 'raw' && source[j - 1] === '{'
        ? /\}~?\}\}/g
        : type === 'comment' && source.startsWith('!--', j)
          ? /--~?\}\}/g
          : /~?\}\}/g
    closer.lastIndex = type === 'comment' ? j + 1 : j
    const m = closer.exec(source) ?? fail(type === 'comment' ? 'unclosed comment' : 'unclosed tag', open)
    const stripRight = m[0].includes('~')
    const inner = source.slice(type === 'comment' ? j + 1 : j, m.index)
    const after = m.index + m[0].length
    let body = inner.trim()
    if (type === 'value' && /^else(?:\s|$)/.test(body)) {
      type = 'else'
      body = body.slice(4).trim()
    }
    // `{{^}}` alone is `{{else}}`
    if (type === 'invert' && body === '') type = 'else'
    tokens.push({ kind: 'tag', type, body, stripLeft, stripRight, at: open })
    i = after
  }
  pushText()
  return tokens
}

/** Trailing spaces and tabs (white space other than line breaks) removed, without a backtracking regex. */
function trimBlankEnd(s: string): string {
  let end = s.length
  while (end > 0 && /[^\S\r\n]/.test(s[end - 1] as string)) end--
  return s.slice(0, end)
}

const STANDALONE: ReadonlySet<TagType> = new Set(['open', 'invert', 'close', 'else', 'comment'])

/** Handlebars' whitespace control: `~` trims, and a block or comment tag alone on its line takes the line with it. */
function applyWhitespace(tokens: Token[]): void {
  const last = tokens.length - 1
  const prevBlank = (i: number): boolean => {
    const prev = tokens[i - 1]
    if (prev === undefined) return true
    if (prev.kind !== 'text') return false
    return (i - 1 === 0 ? /(^|\r?\n)[^\S\r\n]*$/ : /\r?\n[^\S\r\n]*$/).test(prev.original)
  }
  const nextBlank = (i: number): boolean => {
    const next = tokens[i + 1]
    if (next === undefined) return true
    if (next.kind !== 'text') return false
    return (i + 1 === last ? /^[^\S\r\n]*(\r?\n|$)/ : /^[^\S\r\n]*\r?\n/).test(next.original)
  }
  const standalone = tokens.map((t, i) => t.kind === 'tag' && STANDALONE.has(t.type) && prevBlank(i) && nextBlank(i))
  tokens.forEach((t, i) => {
    if (t.kind !== 'tag') return
    const prev = tokens[i - 1]
    const next = tokens[i + 1]
    if (prev?.kind === 'text') {
      if (t.stripLeft) prev.text = prev.text.trimEnd()
      else if (standalone[i]) prev.text = trimBlankEnd(prev.text)
    }
    if (next?.kind === 'text') {
      if (t.stripRight) next.text = next.text.trimStart()
      else if (standalone[i]) next.text = next.text.replace(/^[^\S\r\n]*\r?\n?/, '')
    }
  })
}

const SEGMENT = /^(?:\[([^\]]*)\]|([^\s!"#%&'()*+,./;<=>@[\\\]^`{|}~]+))/

/** Reads one path at the start of `text`; returns it and what follows. */
function readPath(text: string, at: number): { path: PathExpr; rest: string } {
  const bad = (): never => fail(`invalid path in ${JSON.stringify(text)}`, at)
  let rest = text
  const data = rest.startsWith('@')
  if (data) rest = rest.slice(1)
  let up = 0
  while (rest.startsWith('../')) {
    up++
    rest = rest.slice(3)
  }
  const parts: string[] = []
  const self = /^(?:this|\.)(?=$|[\s/.])/.exec(rest)
  if (self) {
    rest = rest.slice(self[0].length)
    if (/^[./]\S/.test(rest)) rest = rest.slice(1)
    else return data ? bad() : { path: { data, up, parts }, rest }
  }
  for (;;) {
    const m = SEGMENT.exec(rest) ?? bad()
    parts.push(m[1] ?? (m[2] as string))
    rest = rest.slice(m[0].length)
    if (!/^[./]\S/.test(rest)) break
    rest = rest.slice(1)
  }
  if (data && up > 0) bad()
  return { path: { data, up, parts }, rest }
}

/** Exactly one path: a second word would be a helper call or a hash argument. */
function parsePath(text: string, at: number, what: string): PathExpr {
  const { path, rest } = readPath(text, at)
  if (rest.trim() !== '') fail(`${what}: helpers and arguments are not supported in ${JSON.stringify(text)}`, at)
  return path
}

const BLOCK_HELPERS = new Set(['if', 'unless', 'each', 'with'])

interface Frame {
  readonly helper: 'if' | 'unless' | 'each' | 'with' | 'section' | 'inverted'
  readonly name: string
  readonly path: PathExpr
  readonly at: number
  body: Node[]
  /** Set once `{{else}}` was seen; nodes go here then. */
  inverse: Node[] | null
  /** An `{{else if x}}` frame closes with the block that opened the chain. */
  readonly chained: boolean
}

function opening(body: string, at: number, inverted: boolean): Omit<Frame, 'body' | 'inverse' | 'chained'> {
  const name = /^\S*/.exec(body)?.[0] as string
  if (!inverted && BLOCK_HELPERS.has(name))
    return {
      helper: name as Frame['helper'],
      name,
      path: parsePath(body.slice(name.length).trim(), at, `#${name} takes one path`),
      at,
    }
  return { helper: inverted ? 'inverted' : 'section', name, path: parsePath(body, at, 'a block'), at }
}

/** A template that is its text, for `template_dialect: static`. */
export const literalTemplate = (text: string): Template => ({ nodes: text ? [{ kind: 'text', text }] : [] })

/** Parses a template. Throws `TemplateError` for a syntax error, an unsupported construct or nesting past `maxDepth`. */
export function parseTemplate(source: string, limits: TemplateLimits = DEFAULT_LIMITS): Template {
  const tokens = tokenize(source)
  applyWhitespace(tokens)
  const root: Node[] = []
  const stack: Frame[] = []
  const target = (): Node[] => {
    const top = stack.at(-1)
    return top === undefined ? root : (top.inverse ?? top.body)
  }
  const push = (f: Omit<Frame, 'body' | 'inverse' | 'chained'>, chained: boolean) => {
    if (stack.length >= limits.maxDepth) fail(`blocks nest deeper than ${limits.maxDepth}`, f.at)
    stack.push({ ...f, body: [], inverse: null, chained })
  }
  const pop = (): void => {
    const f = stack.pop() as Frame
    target().push({ kind: 'block', helper: f.helper, path: f.path, body: f.body, inverse: f.inverse ?? [] })
  }
  for (const t of tokens) {
    if (t.kind === 'text') {
      if (t.text) target().push({ kind: 'text', text: t.text })
      continue
    }
    switch (t.type) {
      case 'comment':
        break
      case 'value':
      case 'raw':
        target().push({ kind: 'value', path: parsePath(t.body, t.at, 'a mustache'), raw: t.type === 'raw' })
        break
      case 'open':
      case 'invert':
        push(opening(t.body, t.at, t.type === 'invert'), false)
        break
      case 'else': {
        const top = stack.at(-1)
        if (top === undefined || top.inverse !== null) return fail('unexpected {{else}}', t.at)
        top.inverse = []
        if (t.body !== '') {
          const [name = ''] = t.body.split(/\s+/)
          if (name !== 'if' && name !== 'unless') fail(`{{else ${name}}} is not supported`, t.at)
          push(opening(t.body, t.at, false), true)
        }
        break
      }
      case 'close': {
        const name = t.body
        let top = stack.at(-1)
        while (top?.chained) {
          pop()
          top = stack.at(-1)
        }
        if (top === undefined) return fail(`unexpected {{/${name}}}`, t.at)
        if (top.name !== name) fail(`{{/${name}}} does not close {{#${top.name}}}`, t.at)
        pop()
        break
      }
    }
  }
  const open = stack.find((f) => !f.chained)
  if (open) fail(`unclosed {{#${open.name}}}`, open.at)
  return { nodes: root }
}

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#x27;',
  '`': '&#x60;',
  '=': '&#x3D;',
}

/** Handlebars' `escapeExpression` set. */
export const escapeHtml = (s: string): string => s.replace(/[&<>"'`=]/g, (c) => ESCAPES[c] as string)

/** Handlebars' falsy: also `0` and an empty array; an empty object is truthy. */
const isEmpty = (v: unknown): boolean => !v || (Array.isArray(v) && v.length === 0)

const own = (v: unknown, key: string): unknown =>
  (typeof v === 'object' && v !== null) || typeof v === 'string'
    ? Object.hasOwn(Object(v), key)
      ? (v as Record<string, unknown>)[key]
      : undefined
    : undefined

interface Scope {
  readonly contexts: readonly unknown[]
  readonly data: Readonly<Record<string, unknown>>
}

/** Renders a parsed template against `data`. Throws `TemplateError` when a limit is reached. */
export function renderTemplate(
  template: Template,
  data: unknown,
  opts: { readonly escape: boolean; readonly limits?: TemplateLimits },
): string {
  const limits = opts.limits ?? DEFAULT_LIMITS
  let out = ''
  let iterations = 0
  const emit = (s: string) => {
    if (out.length + s.length > limits.maxOutput) fail(`output over ${limits.maxOutput} characters`)
    out += s
  }
  const lookup = (p: PathExpr, scope: Scope): unknown => {
    let v: unknown
    if (p.data) {
      const [first = '', ...rest] = p.parts
      v = first === 'root' ? scope.contexts[0] : scope.data[first]
      for (const part of rest) v = own(v, part)
      return v
    }
    v = scope.contexts[scope.contexts.length - 1 - p.up]
    for (const part of p.parts) v = own(v, part)
    return v
  }
  // Handlebars prints an array as its elements joined by commas, and any object as `[object Object]`
  const text = (v: unknown, depth = 0): string => {
    if (v === null || v === undefined) return ''
    if (Array.isArray(v)) return depth >= limits.maxDepth ? '' : v.map((e) => text(e, depth + 1)).join(',')
    if (typeof v === 'object') return '[object Object]'
    return String(v)
  }
  // as Handlebars: a block whose context is the current one adds no level for `../`
  const enter = (scope: Scope, context: unknown, data: Readonly<Record<string, unknown>> = scope.data): Scope => ({
    contexts: context === scope.contexts.at(-1) ? scope.contexts : [...scope.contexts, context],
    data,
  })
  const each = (value: unknown, node: Extract<Node, { kind: 'block' }>, scope: Scope): void => {
    const entries: [string | number, unknown][] = Array.isArray(value)
      ? value.map((v, i) => [i, v])
      : typeof value === 'object' && value !== null
        ? Object.entries(value)
        : []
    if (entries.length === 0) {
      walk(node.inverse, scope)
      return
    }
    entries.forEach(([key, v], i) => {
      if (++iterations > limits.maxIterations) fail(`more than ${limits.maxIterations} iterations`)
      walk(node.body, enter(scope, v, { ...scope.data, index: i, key, first: i === 0, last: i === entries.length - 1 }))
    })
  }
  const walk = (nodes: readonly Node[], scope: Scope): void => {
    for (const node of nodes) {
      if (node.kind === 'text') emit(node.text)
      else if (node.kind === 'value') {
        const s = text(lookup(node.path, scope))
        emit(opts.escape && !node.raw ? escapeHtml(s) : s)
      } else {
        const v = lookup(node.path, scope)
        switch (node.helper) {
          case 'if':
            walk(isEmpty(v) ? node.inverse : node.body, scope)
            break
          case 'unless':
          case 'inverted':
            walk(isEmpty(v) ? node.body : node.inverse, scope)
            break
          case 'with':
            if (isEmpty(v)) walk(node.inverse, scope)
            else walk(node.body, enter(scope, v))
            break
          case 'each':
            each(v, node, scope)
            break
          case 'section':
            // Handlebars' blockHelperMissing: a list iterates, `true` keeps the context, another value becomes it
            if (Array.isArray(v)) each(v, node, scope)
            else if (isEmpty(v)) walk(node.inverse, scope)
            else walk(node.body, v === true ? scope : enter(scope, v))
            break
        }
      }
    }
  }
  walk(template.nodes, { contexts: [data], data: {} })
  return out
}
