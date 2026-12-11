import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import type { AccountId, MailboxId, Uid } from 'haraka/core'
import { type SearchQuery, StoreEngine } from 'haraka-suite/store'
import { accountFile, migrateDb, SqliteTables } from '#suite/store-sqlite/index'

/**
 * The store's share of the 08 §10 M4 IMAP budgets, step by step: each engine call engineDriver would make, timed on
 * its own, so the longest step is the store's event-loop block without the IMAP session, the socket or the scheduler
 * noise of a loaded machine. Reads an existing store-sqlite directory, e.g. one `conformance/imap/perf.ts --keep` built.
 *
 * usage: node conformance/store/sqlite-steps.ts --dir <data>/meta --account perf [--mailbox INBOX] [--runs 5]
 *   [--page 500] [--message-id '<50000.perf@example.test>']
 */
export interface StepReport {
  readonly name: string
  readonly steps: number
  readonly results: number
  /** Medians over the runs, wall time. */
  readonly totalMs: number
  readonly longestStepMs: number
  /** The same in process CPU time, which a loaded machine's scheduler does not inflate. */
  readonly totalCpuMs: number
  readonly longestStepCpuMs: number
}

const median = (xs: readonly number[]) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)] as number
const round = (ms: number) => Math.round(ms * 100) / 100
const cpuMs = () => {
  const u = process.cpuUsage()
  return (u.user + u.system) / 1000
}

function measure(name: string, runs: number, op: (step: <T>(fn: () => T) => T) => number): StepReport {
  const totals: number[] = []
  const longest: number[] = []
  const cpuTotals: number[] = []
  const cpuLongest: number[] = []
  let steps = 0
  let results = 0
  for (let r = 0; r < runs; r++) {
    let max = 0
    let cpuMax = 0
    steps = 0
    const step = <T>(fn: () => T): T => {
      const t = performance.now()
      const c = cpuMs()
      const out = fn()
      cpuMax = Math.max(cpuMax, cpuMs() - c)
      max = Math.max(max, performance.now() - t)
      steps++
      return out
    }
    const t = performance.now()
    const c = cpuMs()
    results = op(step)
    cpuTotals.push(cpuMs() - c)
    totals.push(performance.now() - t)
    longest.push(max)
    cpuLongest.push(cpuMax)
  }
  return {
    name,
    steps,
    results,
    totalMs: round(median(totals)),
    longestStepMs: round(median(longest)),
    totalCpuMs: round(median(cpuTotals)),
    longestStepCpuMs: round(median(cpuLongest)),
  }
}

export function measureSteps(opts: {
  readonly dir: string
  readonly account: AccountId
  readonly mailbox: string
  readonly runs: number
  readonly page: number
  readonly messageId: string
}): StepReport[] {
  const db = new DatabaseSync(accountFile(opts.dir, opts.account))
  try {
    migrateDb(db)
    const engine = new StoreEngine(opts.account, new SqliteTables(db))
    const box = engine.mailboxes().find((m) => m.name === opts.mailbox)?.id as MailboxId
    const all = { ranges: [[1, 0xffff_ffff]] as [Uid, Uid][] }
    const search = (q: SearchQuery) => (step: <T>(fn: () => T) => T) => {
      let found = 0
      for (let after: Uid | null = 0; after !== null; ) {
        const from: Uid = after
        const p = step(() => engine.queryPage(box, q, from, opts.page))
        found += p.uids.length
        after = p.last
      }
      return found
    }
    return [
      measure('status', opts.runs, (step) => step(() => engine.status(box)).messages),
      measure('uids', opts.runs, (step) => step(() => engine.uids(box)).length),
      measure('meta 1:* flags', opts.runs, (step) => {
        let n = 0
        for (let after: Uid | null = 0; after !== null; ) {
          const from: Uid = after
          const p = step(() => engine.metaPage(box, all, from, opts.page, ['flags']))
          n += p.items.length
          after = p.last
        }
        return n
      }),
      measure('search subject', opts.runs, search({ key: 'text', field: 'subject', value: 'quarterly' })),
      measure('search from', opts.runs, search({ key: 'text', field: 'from', value: 'Okafor' })),
      measure('search message-id', opts.runs, search({ key: 'header', name: 'Message-ID', value: opts.messageId })),
      measure('search unseen', opts.runs, search({ key: 'flag', flag: '\\Seen', present: false })),
    ]
  } finally {
    db.close()
  }
}

export function main(argv: readonly string[]): StepReport[] {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      dir: { type: 'string' },
      account: { type: 'string', default: 'perf' },
      mailbox: { type: 'string', default: 'INBOX' },
      runs: { type: 'string', default: '5' },
      page: { type: 'string', default: '500' },
      'message-id': { type: 'string', default: '<50000.perf@example.test>' },
    },
  })
  if (!values.dir) throw new Error('--dir is required')
  return measureSteps({
    dir: values.dir,
    account: values.account as AccountId,
    mailbox: values.mailbox,
    runs: Number(values.runs),
    page: Number(values.page),
    messageId: values['message-id'],
  })
}

if (import.meta.main) process.stdout.write(`${JSON.stringify(main(process.argv.slice(2)), null, 2)}\n`)
