import fs from 'node:fs'
import { RawImap } from '../clients/imap-raw.ts'
import { lmtpSend } from '../clients/lmtp.ts'
import { canonical, normalise } from './normalise.ts'

export interface Endpoint {
  imapPort: number
  lmtpPort: number
  host?: string
}

export async function deliver(port: number, rcpt: string, corpus: string[]): Promise<void> {
  for (const m of corpus) {
    const [reply] = await lmtpSend(port, [rcpt], m)
    if (!reply?.startsWith('250')) throw new Error(`delivery to ${port} failed: ${reply}`)
  }
}

/** one session: the greeting, then each script command's full response */
export async function replay(port: number, user: string, pass: string, script: string[]): Promise<string[][]> {
  const s = new RawImap(port)
  const out: string[][] = [[await s.greeting]]
  await s.run(`LOGIN ${user} ${pass}`)
  for (const cmd of script) out.push(await s.run(cmd))
  s.close()
  return out
}

export interface Difference {
  command: string
  ours: string[]
  reference: string[]
}

export interface DiffReport {
  messages: number
  commands: number
  differing: number
  canonicalDiffering: number
  diffs: Difference[]
  canonicalDiffs: Difference[]
}

/** compares two replays after normalising volatile values, then again after canonical ordering and case */
export function compare(ours: string[][], reference: string[][], script: string[], messages: number): DiffReport {
  const commands = ['(greeting)', ...script]
  const va = new Map<string, string>()
  const vb = new Map<string, string>()
  const diffs: Difference[] = []
  const canonicalDiffs: Difference[] = []
  for (const [i, command] of commands.entries()) {
    const na = normalise(ours[i] ?? [], va)
    const nb = normalise(reference[i] ?? [], vb)
    if (JSON.stringify(na) !== JSON.stringify(nb)) diffs.push({ command, ours: na, reference: nb })
    const ca = canonical(na)
    const cb = canonical(nb)
    if (JSON.stringify(ca) !== JSON.stringify(cb)) canonicalDiffs.push({ command, ours: ca, reference: cb })
  }
  return {
    messages,
    commands: commands.length,
    differing: diffs.length,
    canonicalDiffering: canonicalDiffs.length,
    diffs,
    canonicalDiffs,
  }
}

export function transcript(runs: string[][], script: string[]): string {
  const commands = ['(greeting)', ...script]
  const v = new Map<string, string>()
  return runs.map((lines, i) => `>>> ${commands[i]}\n${normalise(lines, v).join('\n')}`).join('\n')
}

/** the report as JSON plus both normalised transcripts beside it */
export function writeReport(
  file: string,
  report: DiffReport,
  ours: string[][],
  reference: string[][],
  script: string[],
): void {
  fs.writeFileSync(file.replace(/\.json$/, '-ours.txt'), transcript(ours, script))
  fs.writeFileSync(file.replace(/\.json$/, '-reference.txt'), transcript(reference, script))
  fs.writeFileSync(file, JSON.stringify(report, null, 1))
}
