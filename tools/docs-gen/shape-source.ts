import { jsdoc } from './markdown.ts'

/**
 * The JSDoc comment on each key of an object literal in TypeScript source, by dotted path: the descriptions a config
 * shape carries as comments. A character scan of one literal, which is enough for the shapes' plain syntax (keys,
 * strings, nested objects, spreads); the TypeScript compiler API is off limits for tooling.
 */
export function literalComments(text: string, name: string): Map<string, string> {
  const start = new RegExp(`\\b${name}\\b[^=\\n]*=[\\s\\w.(]*\\{`).exec(text)
  if (start === null) throw new Error(`no object literal assigned to ${name}`)
  const found = new Map<string, string>()
  const stack: { open: string; key: string | null }[] = [{ open: '{', key: null }]
  const path = () => stack.flatMap((s) => (s.key === null ? [] : [s.key]))
  let comment = ''
  let lastKey: string | null = null
  let expectKey = true
  let i = start.index + start[0].length
  const skipString = (quote: string) => {
    for (i++; i < text.length && text[i] !== quote; i++) if (text[i] === '\\') i++
    i++
  }
  while (stack.length > 0) {
    if (i >= text.length) throw new Error(`${name}: unterminated object literal`)
    const ch = text[i] as string
    const top = stack.at(-1) as { open: string }
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2)
      if (end < 0) throw new Error(`${name}: unterminated comment`)
      comment = jsdoc(text.slice(i + 2, end))
      i = end + 2
    } else if (text.startsWith('//', i)) {
      const nl = text.indexOf('\n', i)
      i = nl < 0 ? text.length : nl
    } else if (expectKey && top.open === '{' && /[\w'"]/.test(ch)) {
      const m = /^(?:(\w+)|'([^']*)'|"([^"]*)")\s*:/.exec(text.slice(i, i + 200))
      if (m === null) {
        expectKey = false
        continue
      }
      lastKey = (m[1] ?? m[2] ?? m[3]) as string
      if (stack.every((s) => s.open === '{')) found.set([...path(), lastKey].join('.'), comment)
      comment = ''
      expectKey = false
      i += m[0].length
    } else if (ch === "'" || ch === '"' || ch === '`') {
      skipString(ch)
    } else if (ch === '{' || ch === '[' || ch === '(') {
      stack.push({ open: ch, key: ch === '{' && top.open === '{' ? lastKey : null })
      lastKey = null
      expectKey = ch === '{'
      i++
    } else if (ch === '}' || ch === ']' || ch === ')') {
      stack.pop()
      i++
    } else {
      if (ch === ',' && top.open === '{') expectKey = true
      else if (!/\s/.test(ch)) expectKey = false
      i++
    }
  }
  return found
}
