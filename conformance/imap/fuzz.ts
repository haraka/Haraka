import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import type { Writer } from '../../tools/lib/process.ts'
import { parser as imapHandler } from 'imap-handler'
import type {
  CommandFrame,
  LiteralData,
  ParseError,
  Parser,
  ParserState,
} from '../../packages/kernel/suite/src/imap/ast.ts'
import { createFramer, defaultFramerLimits, type FramerEvent } from '../../packages/kernel/suite/src/imap/framer.ts'
import { createParser } from '../../packages/kernel/suite/src/imap/parser/index.ts'
import { loadRfc } from '../../tools/imap-corpus/harvest.ts'
import { prng } from '../../tools/imap-corpus/abnf.ts'
import { commandGenerator, EXTENSION_RFCS, imapGrammar, mutate } from './generate.ts'

/**
 * The IMAP parser fuzz oracle (08 §8): commands generated from RFC 9051's ABNF must all be accepted; mutated ones must
 * get an answer (command or BAD), never an exception, a slow parse or an AST out of proportion to the input; both
 * must frame and parse the same however the bytes are split. Each input is also given to imapkit's parser
 * (imap-handler) and the accept/reject differences are counted by class.
 */

export interface FuzzReport {
  seed: number
  iterations: number
  seconds: number
  valid: number
  mutated: number
  /** Invariant failures; each one fails the run. */
  failures: { kind: string; seed: number; input: string; detail: string }[]
  maxParseMs: number
  /** Accept/reject differences with imap-handler: `ours|theirs` → count and an example. */
  imapkit: Record<string, { count: number; example: string }>
}

const state: ParserState = {
  utf8Accept: true,
  uidOnly: false,
  enabled: new Set(['QRESYNC', 'CONDSTORE']),
  state: 'selected',
}
const notAuth: ParserState = { ...state, state: 'not-authenticated' }
const limits = { ...defaultFramerLimits, maxLiteral: 1 << 20 }

/** Frames `bytes` delivered in `chunks`, accepting every literal; streamed literals are not used here. */
export function frameAll(chunks: readonly Uint8Array[]): { frames: CommandFrame[]; events: unknown[] } {
  const framer = createFramer(limits)
  const frames: CommandFrame[] = []
  const events: unknown[] = []
  let lines: Uint8Array[] = []
  let literals: LiteralData[] = []
  let binary = false
  const take = (evs: readonly FramerEvent[]): boolean => {
    for (const e of evs) {
      const last = events[events.length - 1] as { type?: string; bytes?: string; final?: boolean } | undefined
      if (e.type === 'literal-chunk' && last?.type === 'literal-chunk' && !last.final) {
        // streamed chunks follow the input split; their concatenation must not
        last.bytes += Buffer.from(e.bytes).toString('latin1')
        last.final = e.final
        continue
      }
      events.push('bytes' in e ? { ...e, bytes: Buffer.from(e.bytes).toString('latin1') } : e)
      if (e.type === 'line') lines.push(e.bytes)
      else if (e.type === 'literal-announced') {
        binary = e.binary
        framer.acceptLiteral()
      } else if (e.type === 'literal') literals.push({ kind: 'buffered', bytes: e.bytes, binary })
      else if (e.type === 'command-end') {
        frames.push({ lines, literals })
        lines = []
        literals = []
      } else if (e.type === 'error') {
        lines = []
        literals = []
      }
    }
    return evs.length > 0
  }
  for (const chunk of chunks) {
    take(framer.push(chunk))
    while (take(framer.push(new Uint8Array(0)))) {}
  }
  return { frames, events }
}

function split(bytes: Uint8Array, seed: number): Uint8Array[] {
  const r = prng(seed)
  const out: Uint8Array[] = []
  let at = 0
  while (at < bytes.length) {
    const n = r.int(1, 1 + Math.floor(bytes.length / 3))
    out.push(bytes.subarray(at, at + n))
    at += n
  }
  return out
}

/** Parses in the selected state, then in not-authenticated for LOGIN/AUTHENTICATE/STARTTLS. */
function parse(p: Parser, frame: CommandFrame) {
  const r = p.parse(frame, state)
  if ('reason' in r && / not allowed in /.test(r.reason)) return p.parse(frame, notAuth)
  return r
}

/** The frame as one string with inline literals, the form imap-handler takes (no final CRLF). */
export function frameText(frame: CommandFrame): string {
  let out = ''
  for (const [i, line] of frame.lines.entries()) {
    out += Buffer.from(line).toString('latin1')
    const lit = frame.literals[i]
    if (lit?.kind === 'buffered') out += `\r\n${Buffer.from(lit.bytes).toString('latin1')}`
  }
  return out
}

export function imapkitAccepts(text: string): string | null {
  try {
    imapHandler(text, {
      literalPlus: true,
      literal8: true,
      utf8: true,
      number64: true,
      allowSection: ['BODY', 'BODY.PEEK', 'BINARY', 'BINARY.PEEK', 'BINARY.SIZE'],
    })
    return null
  } catch (e) {
    return (e as Error).message
  }
}

/** Comparable form: byte views of different buffers (Buffer or Uint8Array) compare by content. */
function plain(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (x instanceof Uint8Array) return `#${Buffer.from(x).toString('latin1')}`
    if (typeof x === 'bigint') return `${x}n`
    if (x instanceof Map) return [...x].map(norm)
    if (Array.isArray(x)) return x.map(norm)
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, norm(y)]))
    return x
  }
  return JSON.stringify(norm(v))
}

const shape = (s: string) =>
  s
    .replace(/\d+/g, 'N')
    .replace(/"[^"]*"/g, 'S')
    .slice(0, 48)

export function fuzz(opts: {
  seed: number
  seconds: number
  iterations: number
  rfc9051: string
  extensions: readonly string[]
}): FuzzReport {
  const parser = createParser()
  const gen = commandGenerator(imapGrammar(opts.rfc9051, opts.extensions), opts.seed)
  const report: FuzzReport = {
    seed: opts.seed,
    iterations: 0,
    seconds: 0,
    valid: 0,
    mutated: 0,
    failures: [],
    maxParseMs: 0,
    imapkit: {},
  }
  const start = performance.now()
  const fail = (kind: string, seed: number, input: string, detail: string) => {
    if (report.failures.length < 50)
      report.failures.push({ kind, seed, input: input.slice(0, 400), detail: detail.slice(0, 400) })
  }
  for (let i = 0; i < opts.iterations && performance.now() - start < opts.seconds * 1000; i++) {
    const seed = opts.seed * 1_000_003 + i
    const valid = i % 2 === 0
    const text = valid ? gen.next() : mutate(gen.next(), seed)
    const bytes = Buffer.from(text, valid ? 'utf8' : 'latin1')
    const whole = frameAll([bytes])
    const pieces = frameAll(split(bytes, seed))
    if (!isDeepStrictEqual(whole.events, pieces.events)) fail('chunk-split', seed, text, 'framer events differ')
    for (const [n, frame] of whole.frames.entries()) {
      const t0 = performance.now()
      const result = parse(parser, frame)
      const ms = performance.now() - t0
      report.maxParseMs = Math.max(report.maxParseMs, ms)
      const reason = 'reason' in result ? (result as ParseError).reason : null
      if (reason?.startsWith('Internal error')) fail('throw', seed, text, reason)
      if (ms > 100) fail('slow', seed, text, `${ms.toFixed(1)} ms`)
      const size = plain(result).length
      if (size > 200 + 60 * bytes.length) fail('allocation', seed, text, `AST ${size} chars for ${bytes.length} bytes`)
      if (valid && reason) fail('valid-rejected', seed, text, reason)
      const again = pieces.frames[n] ? parse(parser, pieces.frames[n]) : null
      if (plain(again) !== plain(result)) fail('chunk-split', seed, text, 'parse differs')
      const theirs = imapkitAccepts(frameText(frame))
      if ((reason === null) !== (theirs === null)) {
        const ours = reason === null ? `ok ${(result as { name: string }).name}` : shape(reason)
        const key = `${valid ? 'valid' : 'mutated'} ours:${ours} | imapkit:${theirs === null ? 'ok' : shape(theirs)}`
        const entry = report.imapkit[key] ?? { count: 0, example: frameText(frame).slice(0, 200) }
        report.imapkit[key] = entry
        entry.count++
      }
    }
    if (valid) report.valid++
    else report.mutated++
    report.iterations++
  }
  report.seconds = Math.round((performance.now() - start) / 100) / 10
  return report
}

/**
 * usage: node conformance/imap/fuzz.ts [--seconds 3600] [--iterations N] [--seed 1] [--report conformance/work/imap-fuzz.json]
 *   [--rfc-cache conformance/work/rfc] [--base-only]
 */
export async function main(argv: string[], out: Writer = process.stdout): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      seconds: { type: 'string', default: '60' },
      iterations: { type: 'string', default: String(Number.MAX_SAFE_INTEGER) },
      seed: { type: 'string', default: String(Date.now() % 1_000_000) },
      report: { type: 'string', default: 'conformance/work/imap-fuzz.json' },
      'rfc-cache': { type: 'string', default: 'conformance/work/rfc' },
      /** RFC 9051's grammar alone, without the extension RFCs. */
      'base-only': { type: 'boolean', default: false },
    },
  })
  const report = fuzz({
    seed: Number(values.seed),
    seconds: Number(values.seconds),
    iterations: Number(values.iterations),
    rfc9051: await loadRfc(9051, values['rfc-cache']),
    extensions: values['base-only']
      ? []
      : await Promise.all(EXTENSION_RFCS.map((n) => loadRfc(n, values['rfc-cache']))),
  })
  fs.mkdirSync(path.dirname(values.report), { recursive: true })
  fs.writeFileSync(values.report, `${JSON.stringify(report, null, 1)}\n`)
  const diffs = Object.values(report.imapkit).reduce((n, e) => n + e.count, 0)
  out.write(
    `imap fuzz seed ${report.seed}: ${report.iterations} inputs (${report.valid} valid, ${report.mutated} mutated) in ${report.seconds} s, ` +
      `${report.failures.length} failures, max parse ${report.maxParseMs.toFixed(2)} ms, ${diffs} imapkit differences in ${Object.keys(report.imapkit).length} classes; report in ${values.report}\n`,
  )
  return report.failures.length ? 1 : 0
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
