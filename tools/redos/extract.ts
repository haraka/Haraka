import { readFileSync } from 'node:fs'

/** A regular expression literal in a source file. */
export interface RegexLiteral {
  readonly file: string
  readonly line: number
  readonly source: string
  readonly flags: string
}

/** After these keywords a `/` starts a regular expression; after any other word it divides. */
const KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
])

const isWord = (c: string) => /[\w$]/.test(c)

const ESCAPES: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' }

/** A JavaScript string body's value (the escapes a pattern string uses). */
const cooked = (body: string): string => body.replace(/\\(.)/gs, (_, c: string) => ESCAPES[c] ?? c)

/**
 * The pattern a `new RegExp(\`…\`)` template builds, each `${…}` read as `x` (most substitutions are a name or a
 * fixed sub-pattern); null for a template with a nested template inside a substitution.
 */
function templateSource(code: string, from: number): string | null {
  let out = ''
  for (let i = from; i < code.length; i++) {
    const c = code[i] as string
    if (c === '`') return cooked(out)
    if (c === '\\') {
      out += c + (code[i + 1] ?? '')
      i++
    } else if (c === '$' && code[i + 1] === '{') {
      let depth = 0
      for (i += 2; i < code.length && (code[i] !== '}' || depth > 0); i++) {
        if (code[i] === '`') return null
        if (code[i] === '{') depth++
        else if (code[i] === '}') depth--
      }
      out += 'x'
    } else out += c
  }
  return null
}

/**
 * The regular expression literals in TypeScript or JavaScript source. A small tokenizer: it skips comments, strings
 * and template text (with `${}` nesting) and decides `/` by the previous token. A `/` after `)` or `}` is read as
 * division, so a regex literal that starts a statement after a block, or follows `if (…)`, is missed.
 */
export function regexLiterals(code: string, file = ''): RegexLiteral[] {
  const out: RegexLiteral[] = []
  /** Brace depth of each open `${` (the template resumes when its `}` closes). */
  const templates: number[] = []
  let depth = 0
  let prev = ''
  /** The token before `prev`: `RegExp` then `(` arms the capture of a pattern given as a string or template. */
  let before = ''
  const token = (t: string) => {
    before = prev
    prev = t
  }
  let line = 1
  let i = code.startsWith('#!') ? code.indexOf('\n') : 0
  const n = code.length

  const template = () => {
    // at the character after a backquote or a closing `}` of a substitution
    for (; i < n; i++) {
      const c = code[i] as string
      if (c === '\n') line++
      if (c === '\\') i++
      else if (c === '`') {
        i++
        token('x')
        return
      } else if (c === '$' && code[i + 1] === '{') {
        i += 2
        templates.push(depth)
        token('(')
        return
      }
    }
  }

  while (i < n) {
    const c = code[i] as string
    if (c === '\n') {
      line++
      i++
    } else if (c === ' ' || c === '\t' || c === '\r') i++
    else if (c === '/' && code[i + 1] === '/') {
      const end = code.indexOf('\n', i)
      i = end < 0 ? n : end
    } else if (c === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2)
      const stop = end < 0 ? n : end + 2
      for (let j = i; j < stop; j++) if (code[j] === '\n') line++
      i = stop
    } else if (c === '"' || c === "'") {
      const start = i
      for (i++; i < n && code[i] !== c; i++) if (code[i] === '\\') i++
      i++
      if (prev === '(' && before === 'RegExp')
        out.push({ file, line, source: cooked(code.slice(start + 1, i - 1)), flags: '' })
      token('x')
    } else if (c === '`') {
      if (prev === '(' && before === 'RegExp') {
        const source = templateSource(code, i + 1)
        if (source !== null) out.push({ file, line, source, flags: '' })
      }
      i++
      template()
    } else if (c === '/') {
      const regexStart = prev === '' || (!isWord(prev.at(-1) as string) && !')]}'.includes(prev)) || KEYWORDS.has(prev)
      if (!regexStart) {
        i++
        token('/')
        continue
      }
      let j = i + 1
      let inClass = false
      for (; j < n; j++) {
        const d = code[j]
        if (d === '\\') j++
        else if (d === '[') inClass = true
        else if (d === ']') inClass = false
        else if (d === '/' && !inClass) break
        else if (d === '\n') break
      }
      const source = code.slice(i + 1, j)
      let k = j + 1
      while (k < n && /[a-z]/.test(code[k] as string)) k++
      out.push({ file, line, source, flags: code.slice(j + 1, k) })
      i = k
      token('x')
    } else if (isWord(c)) {
      let j = i
      while (j < n && isWord(code[j] as string)) j++
      token(code.slice(i, j))
      i = j
    } else {
      if (c === '{') depth++
      else if (c === '}') {
        if (templates.length && templates.at(-1) === depth) {
          templates.pop()
          i++
          template()
          continue
        }
        depth--
      }
      token(c)
      i++
    }
  }
  return out
}

export const fileRegexLiterals = (file: string): RegexLiteral[] => regexLiterals(readFileSync(file, 'utf8'), file)
