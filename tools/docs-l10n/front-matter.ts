import type { Hashes } from './markdown.ts'

/** The keys a twin adds to the front matter of its English page. */
export const TWIN_KEYS: readonly string[] = ['sourceHash', 'sections', 'status', 'translatedBy', 'reviewedBy']

export const STATUSES: readonly string[] = ['machine', 'reviewed', 'community']

export interface FrontMatter {
  /** Top-level keys, in order. */
  readonly keys: string[]
  /** Scalar values; a key with a nested map holds an empty string. */
  readonly values: Map<string, string>
  /** The nested map of `sections`: section id to hash. */
  readonly sections: Map<string, string>
}

const unquote = (text: string): string => {
  const t = text.trim()
  const q = t[0]
  return t.length >= 2 && (q === '"' || q === "'") && t.endsWith(q) ? t.slice(1, -1) : t
}

const isIndented = (line: string) => line.startsWith(' ') || line.startsWith('\t')

/** Reads flat `key: value` lines and the one nested map `sections`; other nesting and comments are skipped. */
export function parseFrontMatter(text: string | undefined): FrontMatter {
  const fm: FrontMatter = { keys: [], values: new Map(), sections: new Map() }
  let inSections = false
  for (const line of (text ?? '').split('\n')) {
    if (isIndented(line)) {
      const colon = line.indexOf(':')
      if (inSections && colon > 0) fm.sections.set(unquote(line.slice(0, colon)), unquote(line.slice(colon + 1)))
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0 || line.startsWith('#')) continue
    const key = line.slice(0, colon).trim()
    fm.keys.push(key)
    fm.values.set(key, unquote(line.slice(colon + 1)))
    inSections = key === 'sections'
  }
  return fm
}

/** `source` with `sourceHash` and `sections` rewritten at the top of its front matter; everything else is untouched. */
export function stamp(source: string, { sourceHash, sections }: Hashes): string {
  const lines = source.replaceAll('\r\n', '\n').split('\n')
  const close = lines[0]?.trimEnd() === '---' ? lines.indexOf('---', 1) : -1
  const kept: string[] = []
  let skipping = false
  for (const line of close > 0 ? lines.slice(1, close) : []) {
    const key = isIndented(line) ? undefined : line.slice(0, Math.max(line.indexOf(':'), 0)).trim()
    if (key !== undefined) skipping = key === 'sourceHash' || key === 'sections'
    if (!skipping) kept.push(line)
  }
  const mine = [
    `sourceHash: "${sourceHash}"`,
    'sections:',
    ...[...sections].map(([id, hash]) => `  "${id}": "${hash}"`),
  ]
  const body = close > 0 ? lines.slice(close + 1) : lines
  return ['---', ...mine, ...kept, '---', ...body].join('\n')
}
