import fs from 'node:fs'
import path from 'node:path'
import type { Writer } from '../../tools/lib/process.ts'
import { parseArgs } from 'node:util'
import type { ParserState } from '../../packages/kernel/suite/src/imap/ast.ts'
import { createParser } from '../../packages/kernel/suite/src/imap/parser/index.ts'
import { prng } from '../../tools/imap-corpus/abnf.ts'
import { loadRfc } from '../../tools/imap-corpus/harvest.ts'
import { waitForGreeting } from '../../tools/lib/net.ts'
import { RawImap } from '../clients/imap-raw.ts'
import { dovecotConf, dovecotImage } from '../dovecot/diff.ts'
import { runDetached } from '../lib/docker.ts'
import { frameAll, frameText } from './fuzz.ts'
import { commandGenerator, mutate, rfc9051Grammar } from './generate.ts'

/**
 * Acceptance diff against Dovecot as a black box (08 §8): the same generated and mutated commands go to Dovecot in
 * the selected state, and its BAD / not-BAD answer is compared with ours (a ParseError, or X-UNKNOWN, which the
 * session answers BAD when no plugin takes it). Commands that change the session state are not sent.
 */

/** Verbs that would move the session out of the selected state or end it. */
const SKIP = new Set([
  'LOGIN',
  'AUTHENTICATE',
  'STARTTLS',
  'LOGOUT',
  'COMPRESS',
  'IDLE',
  'SELECT',
  'EXAMINE',
  'CLOSE',
  'UNSELECT',
  'ENABLE',
  'EXPUNGE',
  'MOVE',
  'RENAME',
  'DELETE',
])

export interface AcceptReport {
  sent: number
  same: number
  skipped: number
  timeouts: number
  /** `ours | dovecot` per verb → count and an example. */
  differences: Record<string, { count: number; example: string; dovecot: string }>
}

const state: ParserState = {
  utf8Accept: false,
  uidOnly: false,
  enabled: new Set(['QRESYNC', 'CONDSTORE']),
  state: 'selected',
}

export interface Session {
  send(line: Buffer, tag: string): Promise<string | null>
  close(): void
}

/** A logged-in session with INBOX selected and a few messages in it. */
export async function dovecotSession(port: number, user: string): Promise<Session> {
  const c = new RawImap(port)
  await c.greeting
  await c.run(`LOGIN ${user} pass`)
  await c.run('ENABLE QRESYNC')
  for (const m of ['Subject: one\r\n\r\nbody\r\n', 'Subject: two\r\nFrom: a@b\r\n\r\nx\r\n'])
    await c.run('APPEND INBOX (\\Seen)', m)
  await c.run('SELECT INBOX')
  return {
    async send(line, tag) {
      c.drain()
      c.socket.write(line)
      for (;;) {
        const reply = await c.waitLine(3000)
        if (reply === null || reply.startsWith(`${tag} `)) return reply
      }
    },
    close: () => c.close(),
  }
}

const shape = (s: string) =>
  s
    .replace(/\(\d+\.\d+ \+ \d+\.\d+.*secs\)\.?/, '')
    .replace(/\d+/g, 'N')
    .slice(0, 60)
    .trim()

export async function acceptDiff(
  connect: () => Promise<Session>,
  opts: { rfc9051: string; seed: number; count: number },
): Promise<AcceptReport> {
  const parser = createParser({
    capabilities: [
      'ID',
      'LITERAL+',
      'CHILDREN',
      'CONDSTORE',
      'QRESYNC',
      'SORT',
      'SORT=DISPLAY',
      'THREAD=ORDEREDSUBJECT',
      'THREAD=REFERENCES',
      'ESORT',
      'CONTEXT=SEARCH',
      'PREVIEW',
      'MULTIAPPEND',
      'WITHIN',
      'SAVEDATE',
      'REPLACE',
      'CATENATE',
    ],
  })
  const gen = commandGenerator(rfc9051Grammar(opts.rfc9051), opts.seed)
  const r = prng(opts.seed)
  const report: AcceptReport = { sent: 0, same: 0, skipped: 0, timeouts: 0, differences: {} }
  let session = await connect()
  for (let i = 0; i < opts.count; i++) {
    const text = r.int(0, 1) ? gen.next() : mutate(gen.next(), opts.seed * 7919 + i)
    const { frames } = frameAll([Buffer.from(text, 'latin1')])
    const frame = frames[0]
    const ours = frame ? parser.parse(frame, state) : null
    if (!frame || frames.length !== 1 || !ours?.tag) {
      report.skipped++
      continue
    }
    const wire = frameText(frame)
    const verbs = wire
      .split(' ')
      .slice(1, 3)
      .map((w) => (/^[A-Za-z]*/.exec(w) as RegExpExecArray)[0].toUpperCase())
    if (SKIP.has(verbs[0] as string) || (verbs[0] === 'UID' && SKIP.has(verbs[1] as string))) {
      report.skipped++
      continue
    }
    const tag = `Q${i}`
    const line = Buffer.from(`${tag}${wire.slice(ours.tag.length)}\r\n`, 'latin1')
    const reply = await session.send(line, tag)
    report.sent++
    if (reply === null) {
      report.timeouts++
      session.close()
      session = await connect()
      continue
    }
    const dovecotBad = reply.startsWith(`${tag} BAD`)
    const oursBad = 'reason' in ours || ours.name === 'X-UNKNOWN'
    if (dovecotBad === oursBad) {
      report.same++
      continue
    }
    const ourText = 'reason' in ours ? `BAD ${shape(ours.reason)}` : `ok ${ours.name}`
    const key = `${verbs[0]} | ours ${ourText} | dovecot ${shape(reply.slice(tag.length + 1))}`
    const entry = report.differences[key] ?? { count: 0, example: wire.slice(0, 200), dovecot: reply.slice(0, 200) }
    report.differences[key] = entry
    entry.count++
  }
  session.close()
  return report
}

/** usage: node conformance/imap/dovecot-accept.ts [--count 5000] [--seed 1] [--port 33143] [--start-dovecot] [--report ...] */
export async function main(argv: string[], out: Writer = process.stdout, bin = 'docker'): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      count: { type: 'string', default: '5000' },
      seed: { type: 'string', default: '1' },
      port: { type: 'string', default: '33143' },
      user: { type: 'string', default: 'accept' },
      'start-dovecot': { type: 'boolean', default: false },
      report: { type: 'string', default: 'conformance/work/imap-dovecot-accept.json' },
      'rfc-cache': { type: 'string', default: 'conformance/work/rfc' },
    },
  })
  const port = Number(values.port)
  const container = values['start-dovecot']
    ? await runDetached(
        'haraka-v4-t2imap-accept',
        ['-p', `127.0.0.1:${port}:31143`, '-v', `${dovecotConf}:/etc/dovecot/dovecot.conf:ro`, dovecotImage],
        bin,
      )
    : undefined
  try {
    if (container) await waitForGreeting(port, '* OK', 30_000)
    const report = await acceptDiff(() => dovecotSession(port, values.user), {
      rfc9051: await loadRfc(9051, values['rfc-cache']),
      seed: Number(values.seed),
      count: Number(values.count),
    })
    fs.mkdirSync(path.dirname(values.report), { recursive: true })
    fs.writeFileSync(values.report, `${JSON.stringify(report, null, 1)}\n`)
    const diffs = Object.values(report.differences).reduce((n, d) => n + d.count, 0)
    out.write(
      `dovecot acceptance: ${report.sent} sent, ${report.same} same, ${diffs} differ in ${Object.keys(report.differences).length} classes, ${report.skipped} skipped, ${report.timeouts} timeouts; report in ${values.report}\n`,
    )
    return 0
  } finally {
    await container?.stop()
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
