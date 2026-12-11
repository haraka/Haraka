import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { recurrenceExpander } from '../../../src/groupware/index.ts'
import { eventOf } from '../support/expand.ts'
import { horizonMs, type RuleCase, ruleCase, startMs } from '../support/rule-arb.ts'

/**
 * A differential of the expander against python-dateutil's rrule (BSD-3), run through `uv`:
 * `node packages/kernel/suite/test/groupware/oracle/dateutil-diff.ts [runs] [seed] [--mixed]`. Prints each disagreement and exits 1
 * on one outside the known deviations. `--mixed` adds rules with numbered and plain BYDAY values.
 */
const N = 40

/** Where dateutil and RFC 5545 part ways. */
export function knownDeviation(rule: string): string | null {
  if (/BYDAY=[^;]*\d[A-Z]{2}/.test(rule) && /BYDAY=([^;]*,)?[A-Z]{2}(,|;|$)/.test(rule))
    return 'numbered and plain BYDAY'
  if (rule.includes('FREQ=WEEKLY') && rule.includes('BYSETPOS')) return 'BYSETPOS in the first, partial week'
  if (rule.includes('BYWEEKNO') && /WKST=(?!MO)/.test(rule)) return 'weeks of the previous year under WKST'
  return null
}

function ours(c: RuleCase): string[] {
  const start = startMs(c.start)
  const event = eventOf(`DTSTART:${c.start}`, `RRULE:${c.rule}`)
  const out: string[] = []
  const range = { start, end: start + horizonMs(c.rule) + 1 }
  for (const i of recurrenceExpander.expand(event, range, { floatingTimeZone: 'Etc/UTC', limit: 1e6 })) {
    out.push(i.recurrenceId as string)
    if (out.length > N) break
  }
  return out
}

export function differential(
  runs: number,
  seed: number,
  mixedDays: boolean,
): { cases: number; diffs: string[]; known: number } {
  const cases = fc.sample(ruleCase({ setPos: true, mixedDays }), { numRuns: runs, seed })
  const dir = mkdtempSync(join(tmpdir(), 'd2-dateutil-'))
  try {
    const src = join(dir, 'cases.json')
    const dst = join(dir, 'results.json')
    writeFileSync(src, JSON.stringify(cases.map((c) => ({ ...c, horizon: horizonMs(c.rule), n: N }))))
    const run = spawnSync(
      'uv',
      [
        'run',
        '--quiet',
        '--with',
        'python-dateutil==2.9.0.post0',
        'python3',
        join(import.meta.dirname, 'rrule_oracle.py'),
        src,
        dst,
      ],
      { stdio: 'inherit' },
    )
    if (run.status !== 0) throw new Error(`dateutil oracle failed: ${run.status}`)
    const theirs = JSON.parse(readFileSync(dst, 'utf8')) as (string[] | null)[]
    const diffs: string[] = []
    let known = 0
    cases.forEach((c, i) => {
      const t = theirs[i]
      if (!t) return
      const o = ours(c)
      // dateutil leaves out a DTSTART the rule does not generate; RFC 5545 and JSCalendar count it.
      const startText = `${c.start.slice(0, 4)}-${c.start.slice(4, 6)}-${c.start.slice(6, 8)}T${c.start.slice(9, 11)}:${c.start.slice(11, 13)}:${c.start.slice(13, 15)}`
      if (o[0] === startText && t[0] !== startText) o.shift()
      const mine = o.slice(0, t.length)
      if (JSON.stringify(mine) === JSON.stringify(t) && (t.length === N || o.length === t.length)) return
      if (knownDeviation(c.rule)) known++
      else
        diffs.push(
          `${c.start} ${c.rule}\n  ours     ${o.slice(0, 6).join(' ')} (${o.length})\n  dateutil ${t.slice(0, 6).join(' ')} (${t.length})`,
        )
    })
    return { cases: cases.length, diffs, known }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [runs = '500', seed = '1'] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const { cases, diffs, known } = differential(Number(runs), Number(seed), process.argv.includes('--mixed'))
  for (const d of diffs) process.stdout.write(`${d}\n`)
  process.stdout.write(`dateutil differential: ${cases} rules, ${known} known deviations, ${diffs.length} others\n`)
  process.exitCode = diffs.length > 0 ? 1 : 0
}
