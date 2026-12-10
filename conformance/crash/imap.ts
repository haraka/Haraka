import { execFile } from 'node:child_process'
import { parseArgs, promisify } from 'node:util'
import { RawImap } from '../clients/imap-raw.ts'
import { lmtpSend } from '../clients/lmtp.ts'
import { killHard, spawnServer, type ServerCommand } from '../lib/spawn.ts'
import { runCrashLoop, type CrashLoopResult } from './loop.ts'
import type { Writer } from '../../tools/lib/process.ts'

export interface ImapEndpoints {
  imapPort: number
  lmtpPort: number
}

export interface ImapCrashOptions {
  server: ServerCommand
  user: string
  pass: string
  /** the recipient LMTP delivers to; it must land in INBOX */
  rcpt: string
  /** a second mailbox that already exists */
  other: string
  iterations: number
  /** run after each kill, before the restart; a non-zero exit is a failure (e.g. `haraka store verify`) */
  verify?: ServerCommand
  killAfterMs?: [number, number]
  onIteration?(i: number, ledger: ImapLedger): void
}

export interface Place {
  box: string
  uid: number
}

/**
 * What the clients were promised: every acknowledged LMTP 250, APPEND OK and MOVE COPYUID, the highest UID per
 * mailbox and the highest MODSEQ any client saw.
 */
export class ImapLedger {
  acked = new Map<string, Place>()
  unacked = new Set<string>()
  /** MOVEs sent but unanswered when the server died: either end is correct */
  inflight = new Map<string, string>()
  maxUid = new Map<string, number>()
  maxModseq = 0
  nextId = 0
  counts = { lmtp: 0, append: 0, move: 0 }

  newId(): string {
    const id = String(++this.nextId)
    this.unacked.add(id)
    return id
  }

  ack(id: string, where: Place, kind: keyof ImapLedger['counts']): void {
    this.unacked.delete(id)
    this.acked.set(id, where)
    this.seeUid(where.box, where.uid)
    this.counts[kind]++
  }

  seeUid(box: string, uid: number): void {
    this.maxUid.set(box, Math.max(this.maxUid.get(box) ?? 0, uid))
  }

  seeModseq(lines: string[]): void {
    for (const l of lines)
      for (const m of l.matchAll(/(?:MODSEQ \(|HIGHESTMODSEQ )(\d+)/g))
        this.maxModseq = Math.max(this.maxModseq, Number(m[1]))
  }

  /** compares a post-restart snapshot with the promises, then adopts it as the new expected state */
  reconcile(found: Map<string, Place[]>, status: Record<string, { uidnext: number; hms: number }>): string[] {
    const failures: string[] = []
    for (const [id, where] of this.acked) {
      const places = found.get(id) ?? []
      if (places.length !== 1)
        failures.push(`acknowledged message ${id} found ${places.length} times ${JSON.stringify(places)}`)
      else {
        const p = places[0] as Place
        if ((p.box !== where.box || p.uid !== where.uid) && this.inflight.get(id) !== p.box) {
          failures.push(`message ${id} at ${JSON.stringify(p)}, last acknowledged at ${JSON.stringify(where)}`)
        }
      }
    }
    for (const [id, places] of found) {
      if (places.length > 1 && !this.acked.has(id)) failures.push(`message ${id} duplicated ${JSON.stringify(places)}`)
      else if (!this.acked.has(id) && !this.unacked.has(id))
        failures.push(`unknown message ${id} at ${JSON.stringify(places)}`)
    }
    for (const [box, s] of Object.entries(status)) {
      const seen = this.maxUid.get(box) ?? 0
      if (s.uidnext <= seen) failures.push(`${box} UIDNEXT ${s.uidnext} not above UID ${seen} a client saw`)
    }
    const hms = Math.max(0, ...Object.values(status).map((s) => s.hms))
    if (hms < this.maxModseq) failures.push(`HIGHESTMODSEQ ${hms} below MODSEQ ${this.maxModseq} a client saw`)
    for (const [id, places] of found) {
      // a survivor that was never acknowledged is fine; from now on it must stay where it is
      if (places.length === 1) {
        this.unacked.delete(id)
        this.acked.set(id, places[0] as Place)
      }
    }
    this.inflight.clear()
    return failures
  }
}

async function login(port: number, user: string, pass: string): Promise<RawImap> {
  const s = new RawImap(port)
  await s.greeting
  await s.run(`LOGIN ${user} ${pass}`)
  await s.run('ENABLE CONDSTORE')
  return s
}

/** resolves with null once the server is gone */
const orDead = <T>(s: RawImap, p: Promise<T>) => Promise.race([p, s.closed])

/** One LMTP delivery to `opt.rcpt`, in the ledger; whether it was acknowledged. */
async function deliverOne(port: number, opt: ImapCrashOptions, ledger: ImapLedger): Promise<boolean> {
  const id = ledger.newId()
  const [reply] = await lmtpSend(port, [opt.rcpt], `X-Id: ${id}\r\nSubject: lmtp ${id}\r\n\r\n${'x'.repeat(200)}\r\n`)
  const m = reply?.match(/^250 .* uid=(\d+)/)
  if (m) ledger.ack(id, { box: 'INBOX', uid: Number(m[1]) }, 'lmtp')
  return m !== null && m !== undefined
}

export function imapWorkload(opt: ImapCrashOptions, ledger: ImapLedger) {
  const lmtpLoop = async (port: number, alive: () => boolean) => {
    while (alive()) await deliverOne(port, opt, ledger)
  }
  const appendLoop = async (port: number, alive: () => boolean) => {
    const s = await login(port, opt.user, opt.pass)
    while (alive()) {
      const id = ledger.newId()
      const lines = await orDead(
        s,
        s.run(`APPEND ${opt.other} (\\Seen)`, `X-Id: ${id}\r\nSubject: append ${id}\r\n\r\nbody\r\n`),
      )
      if (!lines) return
      const m = lines.at(-1)?.match(/OK \[APPENDUID \d+ (\d+)\]/)
      if (m) ledger.ack(id, { box: opt.other, uid: Number(m[1]) }, 'append')
    }
    s.close()
  }
  const moveLoop = async (port: number, from: string, to: string, alive: () => boolean) => {
    const s = await login(port, opt.user, opt.pass)
    if (!(await orDead(s, s.run(`SELECT ${from}`)))) return
    while (alive()) {
      const search = await orDead(s, s.run('UID SEARCH ALL'))
      if (!search) return
      const uids = (search.find((l) => l.startsWith('* SEARCH')) ?? '').split(' ').slice(2).map(Number)
      if (!uids.length) {
        await new Promise((r) => setTimeout(r, 2))
        continue
      }
      const uid = uids[Math.floor(Math.random() * uids.length)]
      const fetched = await orDead(s, s.run(`UID FETCH ${uid} (MODSEQ BODY.PEEK[HEADER.FIELDS (X-Id)])`))
      if (!fetched) return
      ledger.seeModseq(fetched)
      const id = fetched.join('\n').match(/X-Id: (\d+)/i)?.[1]
      if (id) ledger.inflight.set(id, to)
      const moved = await orDead(s, s.run(`UID MOVE ${uid} ${to}`))
      if (!moved) return
      if (id) ledger.inflight.delete(id)
      ledger.seeModseq(moved)
      const cu = moved.join('\n').match(/COPYUID \d+ (\d+) (\d+)/)
      if (cu && id) ledger.ack(id, { box: to, uid: Number(cu[2]) }, 'move')
    }
    s.close()
  }
  return (e: ImapEndpoints, alive: () => boolean) =>
    Promise.all(
      [
        lmtpLoop(e.lmtpPort, alive),
        lmtpLoop(e.lmtpPort, alive),
        appendLoop(e.imapPort, alive),
        moveLoop(e.imapPort, 'INBOX', opt.other, alive),
        moveLoop(e.imapPort, opt.other, 'INBOX', alive),
      ].map((p) => p.catch(() => undefined)),
    )
}

export async function imapSnapshot(port: number, opt: Pick<ImapCrashOptions, 'user' | 'pass'>, boxes: string[]) {
  const s = await login(port, opt.user, opt.pass)
  const found = new Map<string, Place[]>()
  const status: Record<string, { uidnext: number; hms: number }> = {}
  for (const box of boxes) {
    const ex = (await s.run(`EXAMINE ${box}`)).join('\n')
    status[box] = { uidnext: Number(ex.match(/UIDNEXT (\d+)/)?.[1]), hms: Number(ex.match(/HIGHESTMODSEQ (\d+)/)?.[1]) }
    if (/\* 0 EXISTS/.test(ex)) continue
    for (const l of await s.run('UID FETCH 1:* (UID BODY.PEEK[HEADER.FIELDS (X-Id)])')) {
      const uid = l.match(/UID (\d+)/)
      const id = l.match(/X-Id: (\d+)/i)
      if (!uid || !id) continue
      found.set(id[1] as string, [...(found.get(id[1] as string) ?? []), { box, uid: Number(uid[1]) }])
    }
  }
  s.close()
  return { found, status }
}

const execFileAsync = promisify(execFile)

export async function imapCrashTest(
  opt: ImapCrashOptions,
): Promise<CrashLoopResult & { counts: ImapLedger['counts']; messages: number }> {
  const ledger = new ImapLedger()
  const boxes = ['INBOX', opt.other]
  const result = await runCrashLoop<ImapEndpoints>({
    iterations: opt.iterations,
    killAfterMs: opt.killAfterMs,
    async start() {
      const s = await spawnServer<ImapEndpoints>(opt.server)
      // The kill timer starts after one acknowledged delivery: on a loaded machine a timed kill can land before any.
      const acked = await deliverOne(s.endpoints.lmtpPort, opt, ledger).catch(() => false)
      if (!acked) {
        await killHard(s.child)
        throw new Error(`no acknowledged delivery before the kill: ${s.output()}`)
      }
      return s
    },
    workload: imapWorkload(opt, ledger),
    check: async (i) => {
      const failures: string[] = []
      if (opt.verify) {
        try {
          await execFileAsync(opt.verify.command, opt.verify.args, {
            cwd: opt.verify.cwd,
            env: { ...process.env, ...opt.verify.env },
          })
        } catch (err) {
          failures.push(`verify failed: ${(err as Error).message}`)
        }
      }
      const again = await spawnServer<ImapEndpoints>(opt.server)
      try {
        const { found, status } = await imapSnapshot(again.endpoints.imapPort, opt, boxes)
        failures.push(...ledger.reconcile(found, status))
      } finally {
        await killHard(again.child)
      }
      opt.onIteration?.(i, ledger)
      return failures.map((f) => `iteration ${i}: ${f}`)
    },
  })
  return { ...result, counts: ledger.counts, messages: ledger.acked.size }
}

/** usage: node conformance/crash/imap.ts --iterations 300 [--verify "cmd args"] -- <server command...> */
export async function main(argv: string[], out: Writer = process.stdout): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      iterations: { type: 'string', default: '300' },
      user: { type: 'string', default: 'alice' },
      pass: { type: 'string', default: 'a' },
      rcpt: { type: 'string', default: 'alice@example.org' },
      other: { type: 'string', default: 'Archive' },
      verify: { type: 'string' },
    },
  })
  const [command, ...args] = positionals
  if (!command) throw new Error('crash: give the server command after --')
  const verifyParts = values.verify?.split(' ')
  const result = await imapCrashTest({
    server: { command, args },
    user: values.user,
    pass: values.pass,
    rcpt: values.rcpt,
    other: values.other,
    iterations: Number(values.iterations),
    verify: verifyParts ? { command: verifyParts[0] as string, args: verifyParts.slice(1) } : undefined,
  })
  out.write(`${JSON.stringify({ ...result, failures: result.failures.slice(0, 20) }, null, 1)}\n`)
  return result.failures.length ? 1 : 0
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
