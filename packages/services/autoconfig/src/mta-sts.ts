import { createHash } from 'node:crypto'
import type { MtaStsSettings } from './config.ts'

/** The policy file (RFC 8461 §3.2), CRLF line ends. Null for mode `none`: the file is then not served. */
export function mtaStsPolicy(s: MtaStsSettings): string | null {
  if (s.mode === 'none') return null
  return ['version: STSv1', `mode: ${s.mode}`, ...s.mx.map((m) => `mx: ${m}`), `max_age: ${s.maxAge}`, ''].join('\r\n')
}

/**
 * The `_mta-sts` TXT `id` (RFC 8461 §3.1: 1–32 alphanumerics, changed whenever the policy changes): a digest of the
 * policy text, so DNS and the file cannot disagree after an edit.
 */
export function mtaStsId(policy: string): string {
  return createHash('sha256').update(policy).digest('hex').slice(0, 20)
}
