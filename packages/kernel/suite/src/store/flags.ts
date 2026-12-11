import { StoreError } from './errors.ts'
import type { Flag, FlagChange, SystemFlag } from './model.ts'

export const SYSTEM_FLAGS: readonly SystemFlag[] = ['\\Seen', '\\Answered', '\\Flagged', '\\Deleted', '\\Draft']
const systemByLower = new Map<string, SystemFlag>(SYSTEM_FLAGS.map((f) => [f.toLowerCase(), f]))

/** RFC 9051 flag-keyword is an atom: printable ASCII without atom-specials or `\`. */
const isKeyword = (flag: string) =>
  flag.length > 0 && [...flag].every((c) => c > ' ' && c < '\x7f' && !'(){%*"\\]'.includes(c))

/**
 * The stored form of a flag list: system flags in canonical case and fixed order, then keywords in first-seen order,
 * deduplicated case-insensitively (contract 9). `\Recent` is never stored.
 */
export function normalizeFlags(flags: readonly Flag[]): Flag[] {
  const system = new Set<SystemFlag>()
  const keywords = new Map<string, string>()
  for (const flag of flags) {
    const lower = flag.toLowerCase()
    if (lower === '\\recent') continue
    const sys = systemByLower.get(lower)
    if (sys) system.add(sys)
    else if (isKeyword(flag)) {
      if (!keywords.has(lower)) keywords.set(lower, flag)
    } else throw new StoreError('STORE_CANNOT', `invalid flag ${JSON.stringify(flag)}`)
  }
  return [...SYSTEM_FLAGS.filter((f) => system.has(f)), ...keywords.values()]
}

export function hasFlag(flags: readonly Flag[], flag: Flag): boolean {
  const lower = flag.toLowerCase()
  return flags.some((f) => f.toLowerCase() === lower)
}

/** Existing keywords keep their case when added again. */
export function applyFlagChange(current: readonly Flag[], change: FlagChange): Flag[] {
  const wanted = normalizeFlags(change.flags)
  switch (change.op) {
    case 'replace':
      return wanted
    case 'add':
      return normalizeFlags([...current, ...wanted])
    case 'remove':
      return current.filter((f) => !hasFlag(wanted, f))
  }
}

export function sameFlags(a: readonly Flag[], b: readonly Flag[]): boolean {
  return a.length === b.length && a.every((f) => hasFlag(b, f))
}

export function keywordsOf(flags: readonly Flag[]): string[] {
  return flags.filter((f) => !f.startsWith('\\'))
}
