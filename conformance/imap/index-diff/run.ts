import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { headerString } from '../../../packages/storage/message-index/src/bytes.ts'
import { indexBuilder, sectionRange } from '../../../packages/storage/message-index/src/index.ts'
import type { ByteRange, MessageIndex, MimePart } from '../../../packages/storage/message-index/src/index.ts'
import type { BlobId } from '../../../packages/kernel/haraka/src/core/index.ts'
import { RawImap } from '../../clients/imap-raw.ts'
import { loadCorpus } from '../../dovecot/corpus.ts'
import { dovecotConf, dovecotImage } from '../../dovecot/diff.ts'
import { deliver } from '../../dovecot/replay.ts'
import { runDetached } from '../../lib/docker.ts'
import { waitForGreeting } from '../../../tools/lib/net.ts'
import type { Writer } from '../../../tools/lib/process.ts'
import { nastyCorpus } from './nasty.ts'
import { bodyStructureText, envelopeText, type ImapValue, parseValues } from './serialise.ts'

export const container = 'haraka-v4-t2imap-index'

/** Dovecot as a black box (07 §10a.3) under this runner's own name and ports */
export async function startDovecot(imapPort: number, lmtpPort: number, bin = 'docker', waitMs = 30_000) {
  const c = await runDetached(
    container,
    [
      '-p',
      `127.0.0.1:${imapPort}:31143`,
      '-p',
      `127.0.0.1:${lmtpPort}:31024`,
      '-v',
      `${dovecotConf}:/etc/dovecot/dovecot.conf:ro`,
      dovecotImage,
    ],
    bin,
  )
  await waitForGreeting(imapPort, '* OK', waitMs)
  return c
}

/** What the reference server returned for one message. */
export interface Reference {
  bytes: string
  size: number
  envelope: ImapValue
  bodyStructure: ImapValue
  /** `BODY[<section>]` contents by section spec */
  sections: Record<string, string>
}

export interface Difference {
  message: number
  item: string
  ours: string
  reference: string
  /** the documented reason (README.md), or null */
  reason: string | null
}

/** every section spec our tree can answer, for BODY[...] comparison */
export function sectionSpecs(root: MimePart): string[] {
  const specs = ['HEADER', 'TEXT']
  const visit = (part: MimePart, top: boolean, n: string) => {
    if (n) specs.push(n, `${n}.MIME`)
    const inner = top ? null : part.message
    if (n && inner) specs.push(`${n}.HEADER`, `${n}.TEXT`)
    const subs = part.children.length ? part.children : inner ? (inner.children.length ? inner.children : [inner]) : []
    for (const [i, c] of subs.entries()) visit(c, false, n ? `${n}.${i + 1}` : `${i + 1}`)
    if (top && !part.children.length) visit(part, false, '1')
  }
  visit(root, true, '')
  return specs
}

function fetchItems(line: string): Map<string, ImapValue> {
  const values = parseValues(line.replace(/^\* \d+ FETCH /, ''))
  const list = values[0] as ImapValue[]
  const out = new Map<string, ImapValue>()
  for (let i = 0; i + 1 < list.length; i += 2) out.set(String(list[i]).toUpperCase(), list[i + 1] as ImapValue)
  return out
}

async function fetchLine(s: RawImap, command: string): Promise<Map<string, ImapValue>> {
  const lines = await s.run(command)
  const tagged = lines.at(-1) as string
  if (!/^T\d+ OK/.test(tagged)) throw new Error(`${command}: ${tagged}`)
  const items = new Map<string, ImapValue>()
  for (const line of lines.filter((l) => /^\* \d+ FETCH /.test(l)))
    for (const [k, v] of fetchItems(line)) items.set(k, v)
  return items
}

/** reads one message and its sections from the reference; `specs` come from our index of the returned bytes */
export async function fetchReference(
  s: RawImap,
  seq: number,
  specsFor: (bytes: string) => string[],
): Promise<Reference> {
  const first = await fetchLine(s, `FETCH ${seq} (RFC822.SIZE ENVELOPE BODYSTRUCTURE BODY.PEEK[])`)
  const bytes = first.get('BODY[]') as string
  const sections: Record<string, string> = {}
  const specs = specsFor(bytes)
  for (let i = 0; i < specs.length; i += 40) {
    const batch = specs.slice(i, i + 40)
    const items = await fetchLine(s, `FETCH ${seq} (${batch.map((b) => `BODY.PEEK[${b}]`).join(' ')})`)
    for (const b of batch) sections[b] = (items.get(`BODY[${b}]`) as string | null) ?? ''
  }
  return {
    bytes,
    size: Number(first.get('RFC822.SIZE')),
    envelope: first.get('ENVELOPE') as ImapValue,
    bodyStructure: first.get('BODYSTRUCTURE') as ImapValue,
    sections,
  }
}

export function indexOf(bytes: string): MessageIndex {
  const b = indexBuilder()
  const raw = Buffer.from(bytes, 'latin1')
  // two pushes, so a chunk boundary falls inside the message
  const cut = Math.floor(raw.length / 2)
  b.push(raw.subarray(0, cut))
  b.push(raw.subarray(cut))
  return b.end({ blob: 'diff' as BlobId, internalDate: 0 })
}

/** A documented difference: `reason` names its README.md entry. */
export interface Explanation {
  reason: string
  test(d: Difference, ours: MessageIndex): boolean
}

const hasMessageGlobal = (b: ImapValue): boolean =>
  Array.isArray(b) &&
  ((typeof b[0] === 'string' && b[0].toLowerCase() === 'message' && String(b[1]).toLowerCase() === 'global') ||
    b.some(hasMessageGlobal))

const utf8 = new TextDecoder('utf-8', { fatal: true })
const validUtf8 = (latin1: string) => {
  try {
    utf8.decode(Buffer.from(latin1, 'latin1'))
    return true
  } catch {
    return false
  }
}
/** the value with every non-UTF-8 byte string read as the index reads header octets, then sent as UTF-8 */
const latin1AsUtf8 = (v: ImapValue): ImapValue =>
  Array.isArray(v)
    ? v.map(latin1AsUtf8)
    : typeof v === 'string' && !validUtf8(v)
      ? Buffer.from(headerString(Buffer.from(v, 'latin1')), 'utf8').toString('latin1')
      : v

const reEncoded = (d: Difference) => {
  if (d.item !== 'ENVELOPE' && d.item !== 'BODYSTRUCTURE') return false
  return isDeepStrictEqual(parseValues(d.ours)[0], latin1AsUtf8(JSON.parse(d.reference) as ImapValue))
}

/** The differences README.md explains. */
export const EXPLANATIONS: Explanation[] = [
  {
    reason: '8-bit header text that is not UTF-8 is sent as UTF-8 of its Latin-1 reading (RFC 6532 §3)',
    test: reEncoded,
  },
  {
    reason: 'message/global is body-type-msg (RFC 9051 §9 media-message)',
    test: (d) => d.item === 'BODYSTRUCTURE' && hasMessageGlobal(parseValues(d.ours)),
  },
  {
    reason: 'message/global sections nest (RFC 9051 §6.4.5)',
    test: (d, ours) =>
      d.item.startsWith('BODY[') && hasMessageGlobal(parseValues(bodyStructureText(ours.bodyStructure))),
  },
]

/** compares our index of the reference's own bytes with what the reference returned */
export function compareMessage(
  message: number,
  ref: Reference,
  explanations: readonly Explanation[] = EXPLANATIONS,
): Difference[] {
  const ours = indexOf(ref.bytes)
  const raw = Buffer.from(ref.bytes, 'latin1')
  const diffs: Difference[] = []
  const add = (item: string, a: string, b: string) => {
    const d: Difference = { message, item, ours: a, reference: b, reason: null }
    d.reason = explanations.find((e) => e.test(d, ours))?.reason ?? null
    diffs.push(d)
  }
  if (ours.size !== ref.size) add('RFC822.SIZE', String(ours.size), String(ref.size))
  const env = envelopeText(ours.envelope)
  if (!isDeepStrictEqual(parseValues(env)[0], ref.envelope)) add('ENVELOPE', env, JSON.stringify(ref.envelope))
  const body = bodyStructureText(ours.bodyStructure)
  if (!isDeepStrictEqual(parseValues(body)[0], ref.bodyStructure))
    add('BODYSTRUCTURE', body, JSON.stringify(ref.bodyStructure))
  for (const [spec, expected] of Object.entries(ref.sections)) {
    // specs come from sectionSpecs over the same bytes, so each resolves
    const range = sectionRange(ours.root, spec) as ByteRange
    const got = raw.subarray(range.start, range.end).toString('latin1')
    if (got !== expected) add(`BODY[${spec}]`, got, expected)
  }
  return diffs
}

export interface IndexDiffReport {
  messages: number
  compared: number
  differing: number
  unexplained: number
  byItem: Record<string, number>
  byReason: Record<string, number>
  diffs: Difference[]
}

export function summarise(messages: number, compared: number, diffs: Difference[]): IndexDiffReport {
  const byItem: Record<string, number> = {}
  const byReason: Record<string, number> = {}
  for (const d of diffs) {
    const item = d.item.replace(/\[[\d.]+/, '[n').replace(/\[n\.?/, '[n.')
    byItem[item] = (byItem[item] ?? 0) + 1
    const reason = d.reason ?? 'unexplained'
    byReason[reason] = (byReason[reason] ?? 0) + 1
  }
  return {
    messages,
    compared,
    differing: new Set(diffs.map((d) => d.message)).size,
    unexplained: diffs.filter((d) => !d.reason).length,
    byItem,
    byReason,
    diffs,
  }
}

export interface RunOptions {
  imapPort: number
  lmtpPort: number
  user: string
  pass: string
  corpus: string[]
}

/** delivers the corpus over LMTP, then compares every message (08 §8, "Message index vs Dovecot") */
export async function indexDiff(o: RunOptions): Promise<IndexDiffReport> {
  await deliver(o.lmtpPort, `${o.user}@example.org`, o.corpus)
  const s = new RawImap(o.imapPort)
  try {
    await s.greeting
    await s.run(`LOGIN ${o.user} ${o.pass}`)
    await s.run('SELECT INBOX')
    const diffs: Difference[] = []
    let sections = 0
    for (let seq = 1; seq <= o.corpus.length; seq++) {
      const ref = await fetchReference(s, seq, (bytes) => sectionSpecs(indexOf(bytes).root))
      sections += Object.keys(ref.sections).length
      diffs.push(...compareMessage(seq, ref))
    }
    return summarise(o.corpus.length, sections, diffs)
  } finally {
    s.close()
  }
}

/**
 * usage: node conformance/imap/index-diff/run.ts [--start-dovecot] [--port 32143,32024] [--user idx1]
 *   [--tests conformance/work/imaptest-src/src/tests] [--generated 300] [--seed 1] [--report conformance/work/index-diff.json]
 * Each run needs an unused user name: Dovecot keeps mail per user. Fails on any unexplained difference.
 */
export async function main(argv: string[], out: Writer = process.stdout, bin = 'docker'): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string', default: '32143,32024' },
      'start-dovecot': { type: 'boolean', default: false },
      user: { type: 'string', default: `idx${Date.now()}` },
      pass: { type: 'string', default: 'pass' },
      tests: { type: 'string', multiple: true, default: [] },
      mbox: { type: 'string', multiple: true, default: [] },
      generated: { type: 'string', default: '300' },
      seed: { type: 'string', default: '1' },
      report: { type: 'string', default: 'conformance/work/index-diff.json' },
    },
  })
  const [imapPort, lmtpPort] = values.port.split(',').map(Number) as [number, number]
  const corpus = [
    ...loadCorpus(values.tests, values.mbox),
    ...nastyCorpus(Number(values.generated), Number(values.seed)),
  ]
  const dovecot = values['start-dovecot'] ? await startDovecot(imapPort, lmtpPort, bin) : undefined
  try {
    const report = await indexDiff({ imapPort, lmtpPort, user: values.user, pass: values.pass, corpus })
    fs.mkdirSync(path.dirname(values.report), { recursive: true })
    fs.writeFileSync(values.report, JSON.stringify(report, null, 1))
    out.write(
      `${report.messages} messages, ${report.compared} sections, ${report.differing} messages differ, ${report.unexplained} unexplained differences; ${JSON.stringify(report.byReason)}; report in ${values.report}\n`,
    )
    return report.unexplained ? 1 : 0
  } finally {
    await dovecot?.stop()
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
