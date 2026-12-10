import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { startServer, waitForBanner } from '../../bench/lib/server.ts'
import { harakaBin, type SetupTools, writeInstance } from '../../bench/lib/v3.ts'
import type { Writer } from '../../tools/lib/process.ts'
import { startMiniServer } from './server.ts'

/** One send, then everything the server writes until it goes quiet. */
export interface Step {
  readonly send: string | Buffer
  /** Send before the banner arrives (early talker). */
  readonly early?: boolean
}

export interface Script {
  readonly name: string
  /** Where the case comes from: a v3 test, a GHSA, an RFC section. */
  readonly source: string
  readonly steps: readonly Step[]
}

export interface StepResult {
  readonly codes: readonly number[]
  readonly closed: boolean
}

export interface Difference {
  readonly script: string
  readonly step: number
  readonly v3: StepResult
  readonly v4: StepResult
}

export type DiffClass = 'intended' | 'v3-bug' | 'bug'

export interface ExpectedDifference {
  readonly script: string
  readonly step: number
  readonly class: DiffClass
  readonly reason: string
}

const EHLO = 'EHLO client.test\r\n'
const TXN = 'MAIL FROM:<a@sender.test>\r\nRCPT TO:<rcpt@example.com>\r\n'
const s = (send: string | Buffer, early = false): Step => (early ? { send, early } : { send })

/** The byte streams sent to both servers. Ported from v3's test/connection.js and the 2026 security fixes. */
export const corpus: readonly Script[] = [
  {
    name: 'transaction',
    source: 'RFC 5321 §3.3',
    steps: [
      s(EHLO),
      s('MAIL FROM:<a@sender.test>\r\n'),
      s('RCPT TO:<rcpt@example.com>\r\n'),
      s('DATA\r\n'),
      s('Subject: x\r\n\r\nhello\r\n.\r\n'),
      s('QUIT\r\n'),
    ],
  },
  {
    name: 'helo-transaction',
    source: 'RFC 5321 §4.1.1.1',
    steps: [s('HELO client.test\r\n'), s(TXN), s('DATA\r\n'), s('hi\r\n.\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'pipelined-group',
    source: 'RFC 2920 §3.1',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s('body\r\n.\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'dot-stuffing',
    source: 'RFC 5321 §4.5.2',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s('..leading\r\n.\r\n'), s('QUIT\r\n')],
  },
  { name: 'mail-before-helo', source: 'v3 cmd_mail', steps: [s('MAIL FROM:<a@b.test>\r\n'), s('QUIT\r\n')] },
  {
    name: 'rcpt-before-mail',
    source: 'v3 cmd_rcpt',
    steps: [s(EHLO), s('RCPT TO:<rcpt@example.com>\r\n'), s('QUIT\r\n')],
  },
  { name: 'data-before-mail', source: 'v3 cmd_data preconditions', steps: [s(EHLO), s('DATA\r\n'), s('QUIT\r\n')] },
  {
    name: 'data-without-rcpt',
    source: 'v3 cmd_data preconditions',
    steps: [s(EHLO), s('MAIL FROM:<a@b.test>\r\n'), s('DATA\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'data-after-rejected-rcpt',
    source: 'RFC 2920 §3.1 (554)',
    steps: [s(EHLO), s('MAIL FROM:<a@b.test>\r\nRCPT TO:<x@elsewhere.test>\r\nDATA\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'rcpt-not-local',
    source: 'v3 rcpt default 550',
    steps: [s(EHLO), s('MAIL FROM:<a@b.test>\r\n'), s('RCPT TO:<x@elsewhere.test>\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'nested-mail',
    source: 'RFC 5321 §4.1.4',
    steps: [s(EHLO), s('MAIL FROM:<a@b.test>\r\n'), s('MAIL FROM:<c@d.test>\r\n'), s('QUIT\r\n')],
  },
  { name: 'rset', source: 'RFC 5321 §4.1.1.5', steps: [s(EHLO), s(TXN), s('RSET\r\n'), s('DATA\r\n'), s('QUIT\r\n')] },
  {
    name: 'arguments-refused',
    source: 'v3 cmd_quit/cmd_rset/cmd_data',
    steps: [s(EHLO), s('RSET x\r\n'), s(`${TXN}`), s('DATA x\r\n'), s('QUIT x\r\n'), s('QUIT\r\n')],
  },
  { name: 'helo-no-host', source: 'v3 cmd_helo', steps: [s('HELO\r\n'), s('EHLO\r\n'), s('QUIT\r\n')] },
  { name: 'helo-control-char', source: 'v3 header injection (cmd_helo)', steps: [s('HELO a\x01b\r\n'), s('QUIT\r\n')] },
  { name: 'helo-bare-cr', source: 'v3 header injection (cmd_helo)', steps: [s('EHLO a\rb\r\n'), s('QUIT\r\n')] },
  {
    name: 'misc-commands',
    source: 'v3 cmd_vrfy/noop/help',
    steps: [
      s(EHLO),
      s('VRFY someone\r\n'),
      s('NOOP\r\n'),
      s('HELP\r\n'),
      s('EXPN list\r\n'),
      s('XYZZY\r\n'),
      s('\r\n'),
      s('QUIT\r\n'),
    ],
  },
  {
    name: 'lowercase',
    source: 'RFC 5321 §2.4',
    steps: [s('ehlo client.test\r\n'), s('mail from:<a@b.test>\r\n'), s('rcpt to:<r@example.com>\r\n'), s('quit\r\n')],
  },
  {
    name: 'lenient-path',
    source: 'v3 rfc1869 non-strict',
    steps: [s(EHLO), s('MAIL FROM: a@b.test\r\n'), s('RCPT TO: r@example.com\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'bad-path',
    source: 'RFC 5321 §4.1.2',
    steps: [s(EHLO), s('MAIL FROM:<a@b.test\r\n'), s('MAIL FROM a@b\r\n'), s('QUIT\r\n')],
  },
  { name: 'bare-lf-command', source: 'RFC 5321 §2.3.8', steps: [s(EHLO), s('NOOP\n'), s('QUIT\r\n')] },
  {
    name: 'long-command',
    source: 'v3 _process_data line_length',
    steps: [s(EHLO), s(`NOOP ${'x'.repeat(600)}\r\n`), s('QUIT\r\n')],
  },
  {
    name: 'long-data-line',
    source: 'v3 data_line_length wrap',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s(`${'y'.repeat(3000)}\r\n.\r\n`), s('QUIT\r\n')],
  },
  {
    name: 'tls-over-plaintext',
    source: 'v3 process_line SSL detection',
    steps: [s(EHLO), s(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x0d, 0x0a]))],
  },
  {
    name: 'tls-over-plaintext-8bit',
    source: 'v3 process_line SSL detection',
    steps: [
      s(EHLO),
      s(Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc, 0x03, 0x03, 0xc0, 0x0d, 0x0a])),
    ],
  },
  { name: 'starttls-not-offered', source: 'v3 tls plugin absent', steps: [s(EHLO), s('STARTTLS\r\n'), s('QUIT\r\n')] },
  {
    name: 'auth-not-offered',
    source: 'v3 auth plugins absent',
    steps: [s(EHLO), s('AUTH PLAIN AGFAYg==\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'smuggle-lf-dot-crlf',
    source: '#3616 bare LF in DATA',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s('body\n.\r\nMAIL FROM:<forged@x.test>\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'smuggle-dot-lf',
    source: '#3616 .<LF>',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s('body\r\n.\nQUIT\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'smuggle-cr-dot',
    source: 'SMTP smuggling <CR>.<CR>',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s('body\r.\r\nmore\r\n.\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'pipelined-after-data',
    source: 'GHSA-rp4q-8m6x-c43c',
    steps: [
      s(EHLO),
      s(`${TXN}DATA\r\n`),
      s('x\r\n.\r\nMAIL FROM:<evil@x.test>\r\nRCPT TO:<victim@example.com>\r\nDATA\r\n'),
      s('QUIT\r\n'),
    ],
  },
  {
    name: 'pipelined-rset-after-data',
    source: 'GHSA-rp4q-8m6x-c43c (RFC 2920 group refused)',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s('x\r\n.\r\nRSET\r\nMAIL FROM:<next@ok.test>\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'pipelined-quit-after-data',
    source: 'GHSA-rp4q-8m6x-c43c (QUIT refused too)',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s('x\r\n.\r\nQUIT\r\n'), s('NOOP\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'partial-after-data',
    source: 'GHSA-rp4q-8m6x-c43c (partial discarded)',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s('x\r\n.\r\nMAIL FROM:<a@b>\r\nRSE'), s('QUIT\r\n')],
  },
  {
    name: 'flood-after-data',
    source: 'GHSA-rp4q-8m6x-c43c (8192 cap)',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s(Buffer.concat([Buffer.from('x\r\n.\r\n'), Buffer.alloc(9000, 0x41)]))],
  },
  {
    name: 'next-after-data-reply',
    source: 'GHSA-rp4q-8m6x-c43c (one-shot)',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s('x\r\n.\r\n'), s('MAIL FROM:<next@ok.test>\r\n'), s('QUIT\r\n')],
  },
  { name: 'double-quit', source: 'v3 #3374', steps: [s(EHLO), s('QUIT\r\nQUIT\r\n')] },
  { name: 'early-talker', source: 'v3 early_talker flag', steps: [s(EHLO, true), s('QUIT\r\n')] },
  {
    name: 'helo-pipelining',
    source: 'v3 non-ESMTP pipelining',
    steps: [s('HELO client.test\r\n'), s(`${TXN}`), s('QUIT\r\n')],
  },
  {
    name: 'unknown-param',
    source: 'RFC 5321 §4.1.1.11',
    steps: [s(EHLO), s('MAIL FROM:<a@b.test> FOO=BAR\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'params-after-helo',
    source: 'v3 cmd_mail esmtp check',
    steps: [s('HELO client.test\r\n'), s('MAIL FROM:<a@b.test> SIZE=10\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'size-ok',
    source: 'RFC 1870',
    steps: [s(EHLO), s('MAIL FROM:<a@b.test> SIZE=100 BODY=8BITMIME\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'size-too-big',
    source: 'RFC 1870 §6.1',
    steps: [s(EHLO), s('MAIL FROM:<a@b.test> SIZE=999999999\r\n'), s('QUIT\r\n')],
  },
  {
    name: 'message-too-big',
    source: 'v3 max_data_exceeded',
    steps: [s(EHLO), s(`${TXN}DATA\r\n`), s(`${`${'z'.repeat(98)}\r\n`.repeat(1100)}.\r\n`), s('QUIT\r\n')],
  },
  {
    name: 'dsn-params',
    source: 'RFC 3461',
    steps: [
      s(EHLO),
      s('MAIL FROM:<a@b.test> RET=HDRS ENVID=abc\r\n'),
      s('RCPT TO:<r@example.com> NOTIFY=SUCCESS,FAILURE ORCPT=rfc822;r+40example.com\r\n'),
      s('RCPT TO:<s@example.com> NOTIFY=BOGUS\r\n'),
      s('QUIT\r\n'),
    ],
  },
  {
    name: 'eight-bit-helo',
    source: 'v3 process_line 8-bit (HELO)',
    steps: [s('HELO client.test\r\n'), s(Buffer.from('NOOP é\r\n')), s('QUIT\r\n')],
  },
  {
    name: 'utf8-address',
    source: 'RFC 6531 §3.4',
    steps: [
      s(EHLO),
      s(Buffer.from('MAIL FROM:<é@b.test>\r\n')),
      s(Buffer.from('MAIL FROM:<é@b.test> SMTPUTF8\r\n')),
      s(Buffer.from('RCPT TO:<é@example.com>\r\n')),
      s('QUIT\r\n'),
    ],
  },
  { name: 'bdat', source: 'RFC 3030', steps: [s(EHLO), s(TXN), s('BDAT 5 LAST\r\nhello'), s('QUIT\r\n')] },
  { name: 'empty-session', source: 'connect and QUIT', steps: [s('QUIT\r\n')] },
]

/** Sends each step and collects the reply codes written until the server is quiet for `quietMs`. */
export async function runScript(
  port: number,
  script: Script,
  quietMs = 150,
  host = '127.0.0.1',
): Promise<StepResult[]> {
  const socket = net.connect({ port, host })
  let buf = ''
  let closed = false
  let lastData = Date.now()
  socket.on('data', (d) => {
    buf += d.toString('latin1')
    lastData = Date.now()
  })
  socket.on('error', () => {})
  socket.on('close', () => {
    closed = true
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve())
    socket.once('error', reject)
  })
  const quiet = async (sentAt: number) => {
    for (;;) {
      await new Promise((r) => setTimeout(r, 10))
      if (closed) return
      if (Date.now() - Math.max(lastData, sentAt) >= quietMs) return
    }
  }
  const take = (): number[] => {
    const lines = buf.split('\r\n')
    buf = lines.pop() as string
    return lines.filter((l) => /^\d{3}( |$)/.test(l)).map((l) => Number(l.slice(0, 3)))
  }
  const results: StepResult[] = []
  if (!script.steps[0]?.early) await quiet(Date.now())
  const banner = take()
  for (const [i, step] of script.steps.entries()) {
    if (!closed) socket.write(step.send)
    await quiet(Date.now())
    if (i === 0 && step.early) await quiet(Date.now())
    results.push({ codes: i === 0 && step.early ? [...banner, ...take()] : take(), closed })
  }
  socket.destroy()
  return results
}

const same = (a: StepResult, b: StepResult) => a.closed === b.closed && a.codes.join() === b.codes.join()

export function compare(script: string, v3: readonly StepResult[], v4: readonly StepResult[]): Difference[] {
  const out: Difference[] = []
  for (let i = 0; i < Math.max(v3.length, v4.length); i++) {
    const a = v3[i] ?? { codes: [], closed: true }
    const b = v4[i] ?? { codes: [], closed: true }
    if (!same(a, b)) out.push({ script, step: i, v3: a, v4: b })
  }
  return out
}

export interface Report {
  readonly explained: readonly (Difference & { class: DiffClass; reason: string })[]
  readonly unexplained: readonly Difference[]
  /** Expected differences that did not happen. */
  readonly stale: readonly ExpectedDifference[]
}

export function classify(diffs: readonly Difference[], expected: readonly ExpectedDifference[]): Report {
  const key = (d: { script: string; step: number }) => `${d.script}#${d.step}`
  const byKey = new Map(expected.map((e) => [key(e), e]))
  const seen = new Set<string>()
  const explained: (Difference & { class: DiffClass; reason: string })[] = []
  const unexplained: Difference[] = []
  for (const d of diffs) {
    const e = byKey.get(key(d))
    if (!e) {
      unexplained.push(d)
      continue
    }
    seen.add(key(d))
    explained.push({ ...d, class: e.class, reason: e.reason })
  }
  return { explained, unexplained, stale: expected.filter((e) => !seen.has(key(e))) }
}

const fmt = (r: StepResult) => `${r.codes.join(',') || '-'}${r.closed ? ' closed' : ''}`

export function formatReport(report: Report): string {
  const lines: string[] = []
  for (const d of report.unexplained)
    lines.push(`UNEXPLAINED ${d.script} step ${d.step}: v3 ${fmt(d.v3)} | v4 ${fmt(d.v4)}`)
  for (const d of report.explained) {
    lines.push(`${d.class.padEnd(8)} ${d.script} step ${d.step}: v3 ${fmt(d.v3)} | v4 ${fmt(d.v4)} — ${d.reason}`)
  }
  for (const e of report.stale) lines.push(`STALE ${e.script} step ${e.step}: expected difference did not occur`)
  return `${lines.join('\n')}\n`
}

export const expectedFile = path.join(import.meta.dirname, 'expected-differences.json')

export async function runCorpus(
  v3Port: number,
  v4Port: number,
  scripts = corpus,
  quietMs = 150,
): Promise<Difference[]> {
  const diffs: Difference[] = []
  for (const script of scripts) {
    const run = (quiet: number) => Promise.all([runScript(v3Port, script, quiet), runScript(v4Port, script, quiet)])
    let [a, b] = await run(quietMs)
    // a reply slower than the quiet window lands in the next step: only a difference a slower run repeats counts
    if (compare(script.name, a, b).length) [a, b] = await run(quietMs * 4)
    diffs.push(...compare(script.name, a, b))
  }
  return diffs
}

/** A v3.4.2 instance matching the mini server: `rcpt_to.in_host_list` (example.com), a queue that accepts, 100 kB max. */
export function writeV3(root: string, port: number, bin = harakaBin, tools?: SetupTools): string {
  const shipped = path.join(path.dirname(path.dirname(bin)), 'config', 'connection.ini')
  const connection = fs.readFileSync(shipped, 'utf8').replace(/^bytes=\d+$/m, 'bytes=100000')
  return writeInstance(
    {
      name: 'smtp-diff',
      port,
      plugins: ['rcpt_to.in_host_list', 'queue_drain'],
      config: { 'connection.ini': connection, me: 'v3.test\n' },
    },
    root,
    tools,
  )
}

export async function main(argv: string[], out: Writer = process.stdout): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      v3: { type: 'string' },
      v4: { type: 'string' },
      'v3-port': { type: 'string', default: '32601' },
      quiet: { type: 'string', default: '150' },
      expected: { type: 'string', default: expectedFile },
      scripts: { type: 'string' },
    },
  })
  const stops: (() => Promise<void>)[] = []
  try {
    let v3Port = Number(values.v3)
    // starts the pinned v3.4.2 from bench/v3, which a fresh CI checkout has not installed
    /* node:coverage ignore next 7 */
    if (!values.v3) {
      v3Port = Number(values['v3-port'])
      const dir = writeV3(path.join(import.meta.dirname, '..', 'work', 'smtp-v3'), v3Port)
      const v3 = startServer({ command: process.execPath, args: [harakaBin, '-c', dir] })
      stops.push(v3.stop)
      await waitForBanner(v3Port, 20_000)
    }
    let v4Port = Number(values.v4)
    if (!values.v4) {
      const v4 = await startMiniServer({ maxMessageBytes: 100_000 })
      stops.push(() => v4.drain(0))
      v4Port = v4.port
    }
    const expected = JSON.parse(fs.readFileSync(values.expected, 'utf8')) as ExpectedDifference[]
    const only = values.scripts?.split(',')
    const scripts = only ? corpus.filter((s) => only.includes(s.name)) : corpus
    const report = classify(
      await runCorpus(v3Port, v4Port, scripts, Number(values.quiet)),
      only ? expected.filter((e) => only.includes(e.script)) : expected,
    )
    out.write(formatReport(report))
    out.write(
      `${scripts.length} scripts; ${report.explained.length} explained, ${report.unexplained.length} unexplained, ${report.stale.length} stale\n`,
    )
    return report.unexplained.length || report.stale.length ? 1 : 0
  } finally {
    for (const stop of stops.reverse()) await stop()
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
