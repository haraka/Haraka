/** The specifiers of the `import 'x'` lines of the catalogs barrel (`ui/webmail/catalogs.ts`). */
export function barrelImports(source: string): string[] {
  const out: string[] = []
  for (const line of source.split('\n')) {
    const head = line.trim()
    if (!head.startsWith('import ')) continue
    const quote = head[7] ?? ''
    if (quote !== "'" && quote !== '"') continue
    const end = head.indexOf(quote, 8)
    if (end > 0) out.push(head.slice(8, end))
  }
  return out
}

/** The namespace files, as paths relative to `ui/webmail`, that the barrel does not import. */
export function missingFromBarrel(barrel: string, files: readonly string[]): string[] {
  const imported = new Set(barrelImports(barrel).map((s) => (s.startsWith('./') ? s.slice(2) : s)))
  return files.filter((f) => !imported.has(f)).sort()
}
