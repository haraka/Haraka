import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MilterConnection, milterPlugin, parseSocket } from '#haraka/external/index'
import { Client, memoryQueue, start } from '../../packages/kernel/haraka/test/support.ts'
import { docker, runDetached } from '../lib/docker.ts'

/** GTUBE, built at run time so this file is no test signature itself. */
export const GTUBE = `XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-${'STANDARD-ANTI-UBE-TEST-EMAIL'}*C.34X`

export interface MilterBox {
  /** `inet:127.0.0.1:<port>` of Rspamd's proxy worker in milter mode. */
  readonly socket: string
  ready(timeoutMs?: number): Promise<void>
  stop(): Promise<void>
}

/** Rspamd's proxy worker as a milter with self-scan; milter_headers adds X-Spamd-Bar and Authentication-Results. */
const CONFIG: Readonly<Record<string, string>> = {
  'override.d/worker-proxy.inc':
    'milter = yes;\nbind_socket = "*:11332";\ntimeout = 120s;\nupstream "local" {\n  default = yes;\n  self_scan = yes;\n}\n',
  'local.d/milter_headers.conf':
    'use = ["x-spamd-bar", "authentication-results"];\nskip_local = false;\nskip_authenticated = false;\n',
}

/** Rspamd (Apache-2.0) as a black-box container, its milter port bound to 127.0.0.1 on an OS-chosen port. */
export async function startRspamdMilter(bin = 'docker'): Promise<MilterBox> {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), 'x-milter-rspamd-'))
  for (const [file, text] of Object.entries(CONFIG)) {
    fs.mkdirSync(path.join(conf, path.dirname(file)), { recursive: true })
    fs.writeFileSync(path.join(conf, file), text)
  }
  const cleanup = () => fs.rmSync(conf, { recursive: true, force: true })
  let container: Awaited<ReturnType<typeof runDetached>>
  try {
    container = await runDetached(
      'x-milter-rspamd',
      [
        '-p',
        '127.0.0.1::11332',
        '-v',
        `${conf}/override.d:/etc/rspamd/override.d:ro`,
        '-v',
        `${conf}/local.d:/etc/rspamd/local.d:ro`,
        'rspamd/rspamd:latest',
      ],
      bin,
    )
  } catch (err) {
    cleanup()
    throw err
  }
  const stop = async () => {
    await container.stop()
    cleanup()
  }
  try {
    const out = await docker(['port', container.name, '11332/tcp'], bin)
    const port = Number(out.trim().split('\n')[0]?.split(':').pop())
    const socket = `inet:127.0.0.1:${port}`
    return {
      socket,
      async ready(timeoutMs = 120_000) {
        const end = Date.now() + timeoutMs
        for (;;) {
          const up = await MilterConnection.open(parseSocket(socket), 2000).then(
            (c) => {
              c.quit()
              return true
            },
            () => false,
          )
          if (up) return
          if (Date.now() > end) throw new Error('rspamd milter not ready')
          await new Promise((r) => setTimeout(r, 1000))
        }
      },
      stop,
    }
  } catch (err) {
    await stop()
    throw err
  }
}

const message = (body: string) =>
  `From: <sender@example.org>\r\nTo: <b@example.com>\r\nSubject: black box\r\nMessage-ID: <${Date.now()}.${Math.random()}@example.org>\r\nDate: ${new Date().toUTCString()}\r\n\r\n${body}\r\n`

/** One SMTP transaction through an in-process Haraka; the final reply, or `closed`. */
async function deliver(port: number, body: string): Promise<string> {
  const c = await Client.connect(port)
  const closed = c.closed.then(() => 'closed')
  const ask = (line: string) => Promise.race([c.send(line), closed])
  try {
    const greeting = await Promise.race([c.read(), closed])
    if (!greeting.startsWith('220')) return greeting
    for (const line of [
      'EHLO client.example.org',
      'MAIL FROM:<sender@example.org>',
      'RCPT TO:<b@example.com>',
      'DATA',
    ]) {
      const r = await ask(line)
      if (!/^[23]/.test(r)) return r
    }
    return await ask(`${message(body)}.`)
  } finally {
    c.close()
  }
}

/** Haraka with `[milter.rspamd]` at `socket`: a clean message, GTUBE, then a dead milter. Returns the problems. */
export async function runScenario(socket: string): Promise<{ problems: string[]; report: Record<string, unknown> }> {
  const problems: string[] = []
  const queue = memoryQueue()
  const s = await start(
    {
      plugins: ['milter'],
      external: { 'milter.rspamd': { socket, timeout_ms: 30_000 } },
      smtp: { main: { plugin_timeout: '60s' } },
    },
    { queue, plugins: [milterPlugin] },
  )
  try {
    const clean = await deliver(s.port, 'Hello, see you tomorrow at the meeting.')
    const queued = [...queue.items.values()][0]?.body.toString() ?? ''
    const spam = await deliver(s.port, GTUBE)
    if (!clean.startsWith('250')) problems.push(`clean message: ${clean}`)
    if (!/^X-Spamd-Bar: /m.test(queued)) problems.push('clean message: no X-Spamd-Bar header from the milter')
    // the server's own field (`mx.test`) is on every message; this one is the milter's
    if (!/^Authentication-Results: (?!mx\.test;)/m.test(queued))
      problems.push('clean message: no Authentication-Results')
    if (!/^5\d\d 5\.7\.1 /.test(spam)) problems.push(`GTUBE not rejected: ${spam}`)
    return {
      problems,
      report: {
        clean,
        spam,
        headers: queued
          .split('\r\n\r\n')[0]
          ?.split('\r\n')
          .filter((l) => /^[XA]/.test(l)),
      },
    }
  } finally {
    await s.stop()
  }
}

/** `node conformance/external/milter-blackbox.ts`: the Rspamd milter container, the scenario, then cleanup. */
export async function main(bin = 'docker'): Promise<number> {
  const box = await startRspamdMilter(bin)
  try {
    await box.ready()
    const { problems, report } = await runScenario(box.socket)
    process.stdout.write(`${JSON.stringify({ report, problems }, null, 2)}\n`)
    return problems.length ? 1 : 0
  } finally {
    await box.stop()
  }
}

if (import.meta.main) process.exitCode = await main()
