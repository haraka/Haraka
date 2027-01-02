import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { checkMail, type MailResult, type Snapshot } from '../checker-mail.ts'
import { History } from '../history.ts'
import { buildMessage } from '../message.ts'
import { type NemesisMode, type NemesisStep, planNemesis } from '../nemesis-plan.ts'
import { Rng } from '../rng.ts'
import { summarize } from '../summary.ts'
import { timelineSvg } from '../timeline.ts'
import { readMailbox } from './imap-reader.ts'
import { type ServerOptions, ServerUnderTest, USER } from './server.ts'
import { sendMail } from './smtp-client.ts'

export interface RunOptions {
  readonly seed: number
  readonly durationMs: number
  readonly workers: number
  readonly nemesis: NemesisMode
  readonly queue: ServerOptions['queue']
  readonly directLocal: boolean
  /** How long after the last fault the acknowledged mail may take to show up before it counts as lost. */
  readonly settleMs: number
  readonly strictDuplicates: boolean
  readonly out: string
  readonly keepData: boolean
  readonly log: (line: string) => void
}

export interface RunOutcome {
  readonly result: MailResult
  readonly out: string
  readonly verify: { ok: boolean; output: string }
  /** ms from the end of the faults until every acknowledged message was readable, null when some never was. */
  readonly recoveryMs: number | null
  readonly startupMs: readonly number[]
}

const SEND_TIMEOUT_MS = 15_000
const READ_EVERY_MS = 1000

/**
 * kill -9 (and SIGSTOP) a real single-process Haraka while producers send mail over SMTP and a reader watches INBOX
 * over IMAP. After the faults stop, the server is restarted if needed, the acknowledged mail gets `settleMs` to
 * arrive, and the history is checked: every 250 after DATA must be readable, and no read may contradict another.
 */
export async function runSmtpKill9(o: RunOptions): Promise<RunOutcome> {
  fs.mkdirSync(o.out, { recursive: true })
  const rng = new Rng(o.seed)
  const history = new History()
  const server = await ServerUnderTest.create({
    root: path.join(o.out, 'install'),
    queue: o.queue,
    directLocal: o.directLocal,
  })
  const runId = `j${o.seed}`
  let stopping = false
  let fatal: string | undefined

  const startServer = async () => {
    const inv = history.invoke('nemesis', 'start')
    try {
      await server.start()
      history.complete(inv, 'ok', { pid: server.pid, ms: server.startupMs.at(-1) })
    } catch (err) {
      history.complete(inv, 'fail', undefined, (err as Error).message)
      fatal = `server did not start: ${(err as Error).message}`
      stopping = true
      throw err
    }
  }
  const snapshot = async (f: 'snapshot' | 'final-read'): Promise<Snapshot | null> => {
    const inv = history.invoke('reader', f)
    try {
      const snap = await readMailbox(server.ports.imap, f === 'final-read')
      history.complete(inv, 'ok', snap)
      return snap
    } catch (err) {
      history.complete(inv, 'fail', undefined, (err as Error).message)
      return null
    }
  }

  await startServer()
  const began = Date.now()

  const producer = async (i: number) => {
    const r = rng.fork(`w${i}`)
    for (let n = 1; !stopping; n++) {
      const id = `${runId}-w${i}-${n}`
      const size = r.chance(0.05) ? r.int(65_536, 262_144) : r.int(500, 4000)
      const message = buildMessage(id, USER.login, size, r)
      const inv = history.invoke(`w${i}`, 'send', { id, size })
      const out = await sendMail(
        server.ports.smtp,
        { from: 'jepsen@sender.test', to: USER.login },
        message,
        SEND_TIMEOUT_MS,
      )
      history.complete(
        inv,
        out.type,
        { id, ...(out.type === 'ok' && { reply: out.reply }) },
        out.type === 'ok' ? undefined : out.error,
      )
      await sleep(out.type === 'ok' ? r.int(0, 30) : r.int(100, 300))
    }
  }

  const reader = async () => {
    while (!stopping) {
      if (server.running) await snapshot('snapshot')
      await sleep(READ_EVERY_MS)
    }
  }

  const crash = async () => {
    const inv = history.invoke('nemesis', 'kill9', { pid: server.pid })
    await server.kill9()
    history.complete(inv, 'ok')
  }
  const apply = async (step: NemesisStep) => {
    if (step.action === 'kill9') {
      await crash()
      await sleep(step.restartAfterMs)
      await startServer()
    } else if (step.action === 'pause') {
      const inv = history.invoke('nemesis', 'pause', { pid: server.pid })
      server.pause()
      history.complete(inv, 'ok')
      await sleep(step.pauseMs)
      const res = history.invoke('nemesis', 'resume')
      server.resume()
      history.complete(res, 'ok')
    } else {
      for (const gap of step.gapsMs) {
        await crash()
        await startServer()
        await sleep(gap)
      }
      await crash()
      await startServer()
    }
  }
  const nemesis = async () => {
    const plan = planNemesis(rng.fork('nemesis'), o.durationMs, o.nemesis)
    o.log(`nemesis plan: ${plan.map((s) => `${(s.at / 1000).toFixed(1)}s ${s.action}`).join(', ') || 'none'}`)
    for (const step of plan) {
      await sleep(Math.max(0, began + step.at - Date.now()))
      if (stopping) return
      await apply(step)
    }
  }

  const progress = setInterval(() => {
    const sends = history.ops.filter((op) => op.f === 'send' && op.type !== 'invoke')
    const count = (t: string) => sends.filter((op) => op.type === t).length
    const kills = history.ops.filter((op) => op.f === 'kill9' && op.type === 'invoke').length
    o.log(
      `t=${Math.round((Date.now() - began) / 1000)}s sends ok=${count('ok')} info=${count('info')} fail=${count('fail')} kills=${kills}`,
    )
  }, 5000)

  const workers = Array.from({ length: o.workers }, (_, i) => producer(i + 1))
  const watching = reader()
  const faults = nemesis().catch((err: Error) => {
    fatal ??= `nemesis: ${err.message}`
  })
  await sleep(o.durationMs)
  stopping = true
  await Promise.all([faults, watching, ...workers])
  clearInterval(progress)

  if (!server.running && fatal === undefined) await startServer().catch(() => undefined)
  server.resume()
  const healed = Date.now()
  let recoveryMs: number | null = null
  if (server.running) {
    const acked = () =>
      history.ops.filter((op) => op.f === 'send' && op.type === 'ok').map((op) => (op.value as { id: string }).id)
    let last = -1
    let stable = 0
    for (;;) {
      const snap = await snapshot('snapshot')
      if (snap) {
        const present = new Set(snap.messages.map((m) => m.id))
        const missing = acked().filter((id) => !present.has(id)).length
        stable = snap.messages.length === last ? stable + 1 : 0
        last = snap.messages.length
        if (missing === 0) recoveryMs ??= Date.now() - healed
        else recoveryMs = null
        if (missing === 0 && stable >= 3) break
      }
      if (Date.now() - healed > o.settleMs) break
      await sleep(READ_EVERY_MS)
    }
    for (let attempt = 0; attempt < 3 && !(await snapshot('final-read')); attempt++) await sleep(1000)
  }

  const verifyInv = history.invoke('reader', 'store-verify')
  const verify = server.running ? await server.verify() : { ok: false, output: 'server not running' }
  history.complete(verifyInv, verify.ok ? 'ok' : 'fail', undefined, verify.ok ? undefined : verify.output)
  await server.stop()

  const result = checkMail(history.ops, { strictDuplicates: o.strictDuplicates })
  fs.writeFileSync(path.join(o.out, 'history.jsonl'), history.toJsonl())
  fs.writeFileSync(path.join(o.out, 'timeline.svg'), timelineSvg(history.ops, result))
  fs.writeFileSync(
    path.join(o.out, 'result.json'),
    `${JSON.stringify({ options: { ...o, log: undefined }, fatal, verify, recoveryMs, startupMs: server.startupMs, result }, null, 2)}\n`,
  )
  if (result.verdict !== 'invalid' && verify.ok && !o.keepData)
    fs.rmSync(path.join(o.out, 'install', 'data'), { recursive: true, force: true })
  o.log(summarize(result))
  o.log(`store verify: ${verify.ok ? 'ok' : 'FAILED'} ${verify.output.split('\n').at(-1) ?? ''}`)
  if (fatal) o.log(`fatal: ${fatal}`)
  o.log(
    `recovery: ${recoveryMs === null ? 'some acknowledged mail never appeared' : `${recoveryMs} ms after the last fault`}`,
  )
  return { result, out: o.out, verify, recoveryMs, startupMs: server.startupMs }
}
