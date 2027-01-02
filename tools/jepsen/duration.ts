const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }

/** `90s`, `2m`, `500ms`, `1h`; a bare number is seconds. */
export function parseDuration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text.trim())
  if (!m) throw new Error(`not a duration: ${text} (examples: 500ms, 60s, 2m)`)
  return Math.round(Number(m[1]) * (UNITS[m[2] ?? 's'] as number))
}
