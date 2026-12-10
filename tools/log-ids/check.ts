import { AssertionError } from 'node:assert'
import type { LogCapture, TimelineEntry } from './capture.ts'
import { defaultScopes, parseLogLine, type LogIds } from './parse.ts'

export interface CheckOptions {
  /** markers accepted in place of an ID */
  scopes?: RegExp
  /** a line naming transaction n while a later transaction of the same connection is open means a missed rebind */
  staleTransactions?: 'error' | 'allow'
}

export interface Violation {
  index: number
  source: string
  line: string
  reason: string
}

interface SessionState {
  started: Set<number>
  openTxn?: number
}

/**
 * Walks the timeline in order. Every non-empty line must carry an explicit scope marker or the ID of a session,
 * transaction or delivery that has started by then (00 §3.2.14). Each physical line is checked on its own, so the
 * continuation lines of a stack trace must repeat the ID too.
 */
export function checkLogIds(timeline: TimelineEntry[], options: CheckOptions = {}): Violation[] {
  const scopes = options.scopes ?? defaultScopes
  const stale = options.staleTransactions ?? 'error'
  const sessions = new Map<string, SessionState>()
  const deliveries = new Set<string>()
  const violations: Violation[] = []

  const idProblem = (ids: LogIds): string | undefined => {
    if (ids.queue !== undefined) return deliveries.has(ids.queue) ? undefined : `delivery ${ids.queue} never started`
    const s = sessions.get(ids.conn)
    if (!s) return `connection ${ids.conn} is not a session of this run`
    if (ids.txn === undefined) return undefined
    if (!Number.isInteger(ids.txn) || !s.started.has(ids.txn)) return `transaction ${ids.conn}.${ids.txn} never started`
    if (stale === 'error' && s.openTxn !== undefined && s.openTxn > ids.txn) {
      return `stale transaction ${ids.conn}.${ids.txn} while ${ids.conn}.${s.openTxn} is open`
    }
    return undefined
  }

  for (const [index, entry] of timeline.entries()) {
    if (entry.kind === 'mark') {
      const m = entry.mark
      if ('queue' in m) {
        if (m.type === 'delivery-start') deliveries.add(m.queue)
        continue
      }
      if (m.type === 'session-start') {
        sessions.set(m.conn, { started: new Set() })
        continue
      }
      const s = sessions.get(m.conn)
      if (!s) throw new Error(`log-ids harness: ${m.type} for ${m.conn} before its session-start`)
      // lines after session-end may still name the session, e.g. observe hooks that run after the reply
      if (m.type === 'session-end') continue
      if (m.type === 'txn-start') {
        s.started.add(m.txn)
        s.openTxn = m.txn
      } else if (s.openTxn === m.txn) delete s.openTxn
      continue
    }
    if (!entry.line.trim()) continue
    const parsed = parseLogLine(entry.line, scopes)
    let reason: string | undefined
    if (parsed.ids) reason = idProblem(parsed.ids)
    else if (!parsed.scope) {
      reason =
        parsed.format === 'unparsed'
          ? 'not in a log format: a console.* call or a write that bypassed the logger?'
          : 'no connection/transaction ID and no scope marker'
    }
    if (reason) violations.push({ index, source: entry.source, line: entry.line, reason })
  }
  return violations
}

export function formatViolations(violations: Violation[], max = 20): string {
  const shown = violations.slice(0, max).map((v) => `  #${v.index} [${v.source}] ${v.reason}\n      ${v.line}`)
  const more = violations.length > max ? [`  ... and ${violations.length - max} more`] : []
  return [`${violations.length} log lines without the right ID:`, ...shown, ...more].join('\n')
}

export function assertLogIds(capture: LogCapture, options?: CheckOptions): void {
  const violations = checkLogIds(capture.timeline, options)
  if (violations.length) throw new AssertionError({ message: formatViolations(violations) })
}

/** asserts that the lines matching `pattern` exist and carry exactly these IDs: the check that an ID is the right one */
export function assertLineIds(
  capture: LogCapture,
  pattern: RegExp,
  expected: LogIds,
  options: CheckOptions = {},
): void {
  const matching = capture.lines.filter((l) => pattern.test(l))
  if (!matching.length) throw new AssertionError({ message: `no log line matches ${pattern}` })
  for (const line of matching) {
    const ids = parseLogLine(line, options.scopes ?? defaultScopes).ids
    if (ids?.conn !== expected.conn || ids.txn !== expected.txn || ids.queue !== expected.queue) {
      throw new AssertionError({ message: `expected ${JSON.stringify(expected)} on: ${line}`, actual: ids, expected })
    }
  }
}
