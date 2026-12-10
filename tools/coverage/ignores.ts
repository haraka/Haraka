import fs from 'node:fs'

export interface IgnoreDirective {
  file: string
  line: number
  directive: string
  hasWhy: boolean
}

const directiveRe = /node:coverage (ignore next(?: \d+)?|disable)\b/
const commentLineRe = /^\s*(\/\/|\/\*|\*)/
const trailingCommentRe = /\*\/\s*\/\/\s*\S/

/**
 * `enable` only closes a `disable`, so it is not counted. A WHY is a comment on the line above that is not itself a
 * directive, or a `// ...` after the directive on the same line.
 */
export function findIgnores(text: string, file: string): IgnoreDirective[] {
  const lines = text.split('\n')
  const out: IgnoreDirective[] = []
  for (const [i, line] of lines.entries()) {
    const m = line.match(directiveRe)
    if (!m) continue
    const above = lines[i - 1] ?? ''
    const hasWhy = trailingCommentRe.test(line) || (commentLineRe.test(above) && !directiveRe.test(above))
    out.push({ file, line: i + 1, directive: m[1] as string, hasWhy })
  }
  return out
}

export function scanIgnores(files: string[]): IgnoreDirective[] {
  return files.flatMap((f) => findIgnores(fs.readFileSync(f, 'utf8'), f))
}

export function formatIgnores(found: IgnoreDirective[]): string {
  const missing = found.filter((d) => !d.hasWhy)
  const lines = [`node:coverage ignores: ${found.length} total, ${missing.length} without a WHY comment`]
  for (const d of found) lines.push(`  ${d.hasWhy ? 'ok  ' : 'FAIL'} ${d.file}:${d.line} ${d.directive}`)
  return lines.join('\n')
}
