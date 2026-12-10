import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { runDetached } from '../lib/docker.ts'
import { waitForGreeting } from '../../tools/lib/net.ts'
import { loadCorpus } from './corpus.ts'
import { compare, deliver, replay, writeReport, type DiffReport } from './replay.ts'
import { SCRIPT } from './script.ts'
import type { Writer } from '../../tools/lib/process.ts'

export const dovecotImage = 'dovecot/dovecot:latest'
export const dovecotConf = path.join(import.meta.dirname, 'dovecot.conf')

/** Dovecot 2.4 with the config beside this file: IMAP on 31143, LMTP on 31024, static password `pass` */
export async function startDovecot(imapPort: number, lmtpPort: number, bin = 'docker') {
  const container = await runDetached(
    'haraka-v4-dovecot-diff',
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
  await waitForGreeting(imapPort, '* OK', 30_000)
  return container
}

export interface DiffOptions {
  ours: { imapPort: number; lmtpPort: number; user: string; pass: string }
  reference: { imapPort: number; lmtpPort: number; user: string; pass: string }
  rcptDomain: string
  corpus: string[]
  script?: string[]
}

/** delivers one corpus to both servers, replays one script against both and diffs the normalised replies (08 §8) */
export async function differential(
  opt: DiffOptions,
): Promise<{ report: DiffReport; ours: string[][]; reference: string[][] }> {
  const script = opt.script ?? SCRIPT
  await deliver(opt.ours.lmtpPort, `${opt.ours.user}@${opt.rcptDomain}`, opt.corpus)
  await deliver(opt.reference.lmtpPort, `${opt.reference.user}@${opt.rcptDomain}`, opt.corpus)
  const ours = await replay(opt.ours.imapPort, opt.ours.user, opt.ours.pass, script)
  const reference = await replay(opt.reference.imapPort, opt.reference.user, opt.reference.pass, script)
  return { report: compare(ours, reference, script, opt.corpus.length), ours, reference }
}

/**
 * usage: node conformance/dovecot/diff.ts --ours 11145,12425 --user diff1 [--reference 31143,31024 | --start-dovecot]
 *   [--tests work/imaptest-src/src/tests] [--mbox file]... [--report conformance/work/diff-report.json]
 *   [--expected documented.json]
 * Each run needs an unused user name: Dovecot keeps mail per user. `--expected` lists the commands whose difference
 * is a documented choice, as strings or `{ command, reason }`; any other difference fails the run.
 */
export async function main(argv: string[], out: Writer = process.stdout, bin = 'docker'): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      ours: { type: 'string' },
      reference: { type: 'string', default: '31143,31024' },
      'start-dovecot': { type: 'boolean', default: false },
      user: { type: 'string' },
      'reference-user': { type: 'string' },
      pass: { type: 'string', default: 'pass' },
      domain: { type: 'string', default: 'example.org' },
      tests: { type: 'string', multiple: true, default: [] },
      mbox: { type: 'string', multiple: true, default: [] },
      report: { type: 'string', default: 'conformance/work/diff-report.json' },
      expected: { type: 'string' },
    },
  })
  if (!values.ours || !values.user) throw new Error('diff: --ours <imap,lmtp> and --user are required')
  const ports = (s: string) => s.split(',').map(Number) as [number, number]
  const [oi, ol] = ports(values.ours)
  const [ri, rl] = ports(values.reference)
  const dovecot = values['start-dovecot'] ? await startDovecot(ri, rl, bin) : undefined
  try {
    const result = await differential({
      ours: { imapPort: oi, lmtpPort: ol, user: values.user, pass: values.pass },
      reference: { imapPort: ri, lmtpPort: rl, user: values['reference-user'] ?? values.user, pass: values.pass },
      rcptDomain: values.domain,
      corpus: loadCorpus(values.tests, values.mbox),
    })
    fs.mkdirSync(path.dirname(values.report), { recursive: true })
    writeReport(values.report, result.report, result.ours, result.reference, SCRIPT)
    const r = result.report
    const entries = values.expected
      ? (JSON.parse(fs.readFileSync(values.expected, 'utf8')) as (string | { command: string; reason: string })[])
      : []
    const documented = entries.map((e) => (typeof e === 'string' ? e : e.command))
    const unexplained = r.canonicalDiffs.filter((d) => !documented.includes(d.command))
    out.write(
      `${r.messages} messages, ${r.commands} commands, ${r.differing} differ after normalising, ${r.canonicalDiffering} after canonical ordering, ${unexplained.length} unexplained; report in ${values.report}\n`,
    )
    return unexplained.length ? 1 : 0
  } finally {
    await dovecot?.stop()
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
