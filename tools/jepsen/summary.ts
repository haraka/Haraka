import type { MailResult } from './checker-mail.ts'

const list = (title: string, items: readonly string[], max = 8): string[] =>
  items.length === 0
    ? []
    : [`  ${title} (${items.length}): ${items.slice(0, max).join(', ')}${items.length > max ? ', ...' : ''}`]

/** The lines a run prints at the end: the counts, then each violation with a few examples. */
export function summarize(r: MailResult): string {
  const lines = [
    `verdict: ${r.verdict}`,
    `  attempted ${r.attempted}, acknowledged ${r.acknowledged}, indeterminate ${r.indeterminate}, rejected ${r.rejected}, read ${r.read}`,
    ...list(
      'LOST acknowledged messages',
      r.lost.map((l) => `${l.id}${l.after ? ` (${Math.round(l.after.msBefore)} ms after ${l.after.f})` : ''}`),
    ),
    ...list('recovered after an unknown outcome', r.recovered),
    ...list('unexpected messages', r.unexpected),
    ...list('rejected but delivered', r.rejectedButPresent),
    ...list(
      'duplicated',
      Object.entries(r.duplicated).map(([id, n]) => `${id} x${n}`),
    ),
    ...list('corrupted bodies', r.corrupted),
    ...list('vanished after being read', r.vanished),
    ...list(
      'UID changed',
      r.uidChanged.map((c) => `${c.id} ${c.before}->${c.after}`),
    ),
    ...list('counter regressions', r.counterRegressions),
    ...list('UID order violations in reads', r.uidOrderViolations.map(String)),
  ]
  if (r.uidValidityChanged) lines.push('  UIDVALIDITY changed during the run')
  if (!r.finalReadFound) lines.push('  no final read: the server never answered after recovery')
  return lines.join('\n')
}
