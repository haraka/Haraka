import { parseArgs } from 'node:util'
import type { Reply } from '@haraka/core'
import {
  chunking,
  createExtensionRegistry,
  createServerEngine,
  eightBitMime,
  enhancedStatusCodes,
  pipelining,
  size,
  smtpUtf8,
  type SmtpServerEngine,
  type SmtpServerEvent,
  type SmtpServerInput,
} from '@haraka/smtp'
import type { EngineAction } from '@haraka/wire'
import type { Writer } from '../../tools/lib/process.ts'

/** 05 §8.3 budgets for the parts the engine owns (no kernel, no plugins, no sockets). */
export const budgets = {
  /** core CPU per MB of DATA */
  dataMsPerMb: 1,
  /** core CPU per 2 KB message on a reused session */
  messageMs: 0.1,
}

const extensions = createExtensionRegistry([
  pipelining,
  size(50_000_000),
  eightBitMime,
  smtpUtf8,
  enhancedStatusCodes,
  chunking,
])
const ehloReply: Reply = {
  code: 250,
  lines: ['bench Hello', 'PIPELINING', 'SIZE 50000000', '8BITMIME', 'SMTPUTF8', 'ENHANCEDSTATUSCODES', 'CHUNKING'],
}
const ok: Reply = { code: 250, enhanced: '2.0.0', lines: ['OK'] }
const go: Reply = { code: 354, lines: ['go ahead'] }

/** A static responder; data events are counted, the way a session that spools would touch them. */
function answer(actions: readonly EngineAction<SmtpServerEvent>[], state: { bytes: number }): SmtpServerInput | null {
  let input: SmtpServerInput | null = null
  for (const a of actions) {
    if (a.type !== 'event') continue
    const ev = a.event
    if (ev.type === 'data') {
      state.bytes += ev.bytes.length
      if (ev.last) input = { type: 'reply', reply: ok }
    } else if (ev.type === 'command') {
      input = { type: 'reply', reply: ev.command.verb === 'EHLO' ? ehloReply : ev.command.verb === 'DATA' ? go : ok }
    }
  }
  return input
}

/** Pushes `bytes` and answers every event until the engine is idle. */
export function drive(engine: SmtpServerEngine, bytes: Buffer, state: { bytes: number }): void {
  let input = answer(engine.push(bytes), state)
  while (input) input = answer(engine.submit(input), state)
}

export function session(): { engine: SmtpServerEngine; state: { bytes: number } } {
  const engine = createServerEngine({
    mode: 'smtp',
    extensions,
    maxCommandLine: 512,
    maxDataLine: 1000,
    maxMessageBytes: 50_000_000,
    maxErrors: 0,
    limits: {},
    bareLineEndings: 'reject',
    earlyTalkerDelayMs: 0,
  })
  const state = { bytes: 0 }
  answer(engine.submit({ type: 'banner', reply: { code: 220, lines: ['bench ESMTP'] } }), state)
  drive(engine, Buffer.from('EHLO client.bench\r\n'), state)
  return { engine, state }
}

/** A message body of about `bytes`: 76-column lines (base64-like), with a dot-stuffed line every 100 lines. */
export function body(bytes: number): Buffer {
  const lines: string[] = ['From: a@b.bench', 'To: c@d.bench', 'Subject: bench', '']
  let n = 0
  for (let total = 60; total < bytes; total += 78, n++)
    lines.push(n % 100 === 0 ? `..${'x'.repeat(74)}` : 'Q'.repeat(76))
  return Buffer.from(`${lines.join('\r\n')}\r\n.\r\n`)
}

const ENVELOPE = Buffer.from('MAIL FROM:<a@b.bench>\r\nRCPT TO:<c@d.bench>\r\nDATA\r\n')
const RSET = Buffer.from('RSET\r\n')

/** One whole transaction on a reused session: envelope pipelined, body in `chunk`-byte reads, RSET after. */
export function message(s: ReturnType<typeof session>, msg: Buffer, chunk = 65_536): void {
  drive(s.engine, ENVELOPE, s.state)
  for (let i = 0; i < msg.length; i += chunk) drive(s.engine, msg.subarray(i, i + chunk), s.state)
  drive(s.engine, RSET, s.state)
}

export interface Measurement {
  readonly name: string
  readonly iterations: number
  /** CPU (user+system) per iteration, ms. */
  readonly cpuMs: number
  readonly budgetMs?: number
  readonly ok?: boolean
}

/** CPU time per iteration (process.cpuUsage), after `warmup` untimed runs. */
export function measure(
  name: string,
  iterations: number,
  fn: () => void,
  budgetMs?: number,
  warmup = iterations,
): Measurement {
  for (let i = 0; i < warmup; i++) fn()
  const start = process.cpuUsage()
  for (let i = 0; i < iterations; i++) fn()
  const used = process.cpuUsage(start)
  const cpuMs = (used.user + used.system) / 1000 / iterations
  return budgetMs === undefined
    ? { name, iterations, cpuMs }
    : { name, iterations, cpuMs, budgetMs, ok: cpuMs <= budgetMs }
}

export function runAll(scale = 1): Measurement[] {
  const n = (count: number) => Math.max(1, Math.round(count * scale))
  const s = session()
  const two = body(2048)
  const mb = body(1_048_576)
  const command = Buffer.from('NOOP\r\n')
  const mail = Buffer.from('MAIL FROM:<sender@example.bench> SIZE=2048 BODY=8BITMIME\r\n')
  return [
    measure('command: NOOP (push + reply)', n(20_000), () => drive(s.engine, command, s.state)),
    measure('command: MAIL with params + RSET', n(10_000), () => {
      drive(s.engine, mail, s.state)
      drive(s.engine, RSET, s.state)
    }),
    measure('message: 2 KB on a reused session', n(5_000), () => message(s, two), budgets.messageMs),
    measure('DATA: 1 MB in 64 KiB reads', n(50), () => message(s, mb), budgets.dataMsPerMb),
    measure('DATA: 1 MB in 1 KiB reads', n(20), () => message(s, mb, 1024), budgets.dataMsPerMb),
  ]
}

export function formatMeasurements(rows: readonly Measurement[]): string {
  return `${rows
    .map((r) => {
      const verdict = r.budgetMs === undefined ? '' : `  budget ${r.budgetMs} ms ${r.ok ? 'ok' : 'OVER'}`
      return `${r.name.padEnd(40)} ${(r.cpuMs * 1000).toFixed(2).padStart(10)} µs CPU${verdict}`
    })
    .join('\n')}\n`
}

export function main(argv: string[], out: Writer = process.stdout): number {
  const { values } = parseArgs({ args: argv, options: { scale: { type: 'string', default: '1' } } })
  const rows = runAll(Number(values.scale))
  out.write(`node ${process.version}\n${formatMeasurements(rows)}`)
  return rows.every((r) => r.ok !== false) ? 0 : 1
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
