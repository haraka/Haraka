import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { startServer, waitForBanner } from '../../bench/lib/server.ts'

/**
 * Crash injection against the real server (00 §8 phase 1 exit check c): native and v3 plugins that throw, reject,
 * hang, drop a rejected promise, or call next() twice, in session and transaction hooks. Each must cost the client
 * one 4xx and nothing else: the session goes on, the process keeps serving. Null MX is outbound's and is checked in
 * the in-process suite (packages/kernel/haraka/test/crash.test.ts).
 */

const NATIVE = `const hang = () => new Promise(() => {})
const by = (who, kind) => {
  if (kind === 'throw') throw new Error('injected throw in ' + who)
  if (kind === 'reject') return Promise.reject(new Error('injected reject in ' + who))
  if (kind === 'hang') return hang()
  if (kind === 'dropped') { Promise.reject(new Error('injected dropped promise in ' + who)); return undefined }
  return undefined
}
export default {
  kind: 'plugin',
  name: 'crash_native',
  hooks: {
    helo: (_ctx, host) => by('helo', host.split('.')[0]),
    ehlo: (_ctx, host) => by('ehlo', host.split('.')[0]),
    mail: (_ctx, from) => by('mail', from.user),
    rcpt: (_ctx, rcpt) => by('rcpt', rcpt.address.user),
    data_post: (ctx) => by('data_post', ctx.txn.headers.first('X-Crash')),
    queue: (ctx) => by('queue', ctx.txn.headers.first('X-Crash-Queue')) ?? { id: 'crash-ok', text: 'accepted ' + ctx.txn.id },
  },
}
`

const LEGACY = `exports.register = function () { this.timeout = 1 }
exports.hook_rcpt = function (next, connection, params) {
  const user = params[0].user
  if (user === 'lthrow') throw new Error('injected v3 throw')
  if (user === 'lhang') return
  if (user === 'ldouble') { next(); next(); return }
  next()
}
exports.hook_mail = async function (next, connection, params) {
  if (params[0].user === 'lreject') throw new Error('injected v3 async reject')
  next()
}
`

export interface CrashCase {
  readonly name: string
  readonly lines: readonly string[]
  /** The reply to the last line. */
  readonly expect: RegExp
}

const tx = (rcpt: string, extra = '') => [
  'MAIL FROM:<ok@sender.test>',
  `RCPT TO:<${rcpt}@example.com>`,
  'DATA',
  `Subject: crash\r\n${extra}\r\nbody\r\n.`,
]

export const crashCases: readonly CrashCase[] = [
  ...['throw', 'reject', 'hang'].map((k) => ({
    name: `native ${k} in helo`,
    lines: [`HELO ${k}.test`],
    expect: /^451 /,
  })),
  ...['throw', 'reject', 'hang'].map((k) => ({
    name: `native ${k} in mail`,
    lines: ['EHLO c.test', `MAIL FROM:<${k}@x.test>`],
    expect: /^451 4\.3\.0 /,
  })),
  ...['throw', 'reject', 'hang'].map((k) => ({
    name: `native ${k} in rcpt`,
    lines: ['EHLO c.test', 'MAIL FROM:<ok@x.test>', `RCPT TO:<${k}@example.com>`],
    expect: /^451 4\.3\.0 /,
  })),
  {
    name: 'native dropped promise in rcpt',
    lines: ['EHLO c.test', ...tx('dropped')],
    expect: /^250 2\.0\.0 accepted /,
  },
  ...['throw', 'reject', 'hang'].map((k) => ({
    name: `native ${k} in data_post`,
    lines: ['EHLO c.test', ...tx('ok', `X-Crash: ${k}\r\n`)],
    expect: /^451 4\.3\.0 /,
  })),
  ...['throw', 'reject', 'hang'].map((k) => ({
    name: `native ${k} in queue`,
    lines: ['EHLO c.test', ...tx('ok', `X-Crash-Queue: ${k}\r\n`)],
    expect: /^451 4\.3\.0 /,
  })),
  {
    name: 'v3 throw in rcpt',
    lines: ['EHLO c.test', 'MAIL FROM:<ok@x.test>', 'RCPT TO:<lthrow@example.com>'],
    expect: /^451 4\.3\.0 /,
  },
  {
    name: 'v3 next() never called in rcpt',
    lines: ['EHLO c.test', 'MAIL FROM:<ok@x.test>', 'RCPT TO:<lhang@example.com>'],
    expect: /^451 4\.3\.0 /,
  },
  { name: 'v3 next() twice in rcpt', lines: ['EHLO c.test', ...tx('ldouble')], expect: /^250 2\.0\.0 accepted / },
  { name: 'v3 async reject in mail', lines: ['EHLO c.test', 'MAIL FROM:<lreject@x.test>'], expect: /^451 4\.3\.0 / },
  {
    name: 'a clean transaction after all of them',
    lines: ['EHLO c.test', ...tx('fine')],
    expect: /^250 2\.0\.0 accepted /,
  },
]

/** An install root with the crash plugins: `haraka -c <dir>`. */
export function writeCrashInstance(dir: string, port: number, httpPort: number): string {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'plugins', 'crash_native.mjs'), NATIVE)
  fs.writeFileSync(path.join(dir, 'plugins', 'crash_legacy.js'), LEGACY)
  const files: Record<string, string> = {
    plugins: 'crash_native\ncrash_legacy\n',
    'smtp.ini': `[main]\nplugin_timeout=1s\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=${port}\ntls=none\n`,
    // no config/services: a v3-style install, whose admin API is off unless enabled; the liveness probe uses it
    'http.ini': `[main]\nenabled=true\nhost=127.0.0.1\nport=${httpPort}\n`,
    'log.ini': '[main]\nlevel=notice\n',
    me: 'crash.test\n',
  }
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'config', f), text)
  return dir
}

/** One reply (all lines) per command, over a plain socket. */
async function converse(port: number, lines: readonly string[]): Promise<string[]> {
  const socket = net.connect(port, '127.0.0.1')
  socket.setEncoding('utf8')
  let buf = ''
  const replies: string[] = []
  let want = 1 + lines.length
  await new Promise<void>((resolve, reject) => {
    socket.on('error', reject)
    socket.on('close', () => resolve())
    let sent = 0
    socket.on('data', (d: string) => {
      if (want <= 0) return
      buf += d
      for (
        let m = /^(?:\d{3}-[^\n]*\n)*\d{3}(?: [^\n]*)?\n/.exec(buf);
        m;
        m = /^(?:\d{3}-[^\n]*\n)*\d{3}(?: [^\n]*)?\n/.exec(buf)
      ) {
        buf = buf.slice(m[0].length)
        replies.push(m[0].trimEnd())
        if (--want === 0) {
          socket.end('QUIT\r\n')
          return
        }
        socket.write(`${lines[sent++]}\r\n`)
      }
    })
  })
  return replies
}

export interface CrashResult {
  readonly name: string
  readonly reply: string
  readonly ok: boolean
}

/** Runs every case against a running server; then the process must still answer /livez. */
export async function runCrashCases(
  port: number,
  httpPort: number,
  cases: readonly CrashCase[] = crashCases,
): Promise<{ results: CrashResult[]; alive: boolean; dropped: number }> {
  const results: CrashResult[] = []
  for (const c of cases) {
    const replies = await converse(port, c.lines).catch((err: Error) => [`connection failed: ${err.message}`])
    const reply = replies.at(-1) ?? ''
    results.push({ name: c.name, reply, ok: c.expect.test(reply) })
  }
  const live = await fetch(`http://127.0.0.1:${httpPort}/api/v1/livez`).then(
    (r) => r.ok,
    () => false,
  )
  const metrics = await fetch(`http://127.0.0.1:${httpPort}/api/v1/metrics`).then(
    (r) => r.text(),
    () => '',
  )
  const dropped = Number(/^haraka_unhandled_rejections_total (\d+)$/m.exec(metrics)?.[1] ?? 0)
  return { results, alive: live, dropped }
}

export async function main(
  argv: string[],
  out: (s: string) => void = (s) => void process.stdout.write(s),
): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string', default: path.join(import.meta.dirname, '..', 'work', 'crash-server') },
      port: { type: 'string', default: '21125' },
      http: { type: 'string', default: '21180' },
      cli: {
        type: 'string',
        default: path.join(import.meta.dirname, '..', '..', 'packages', 'kernel', 'haraka', 'src', 'cli.ts'),
      },
    },
  })
  const port = Number(values.port)
  const httpPort = Number(values.http)
  const dir = writeCrashInstance(values.dir, port, httpPort)
  const env: Record<string, string> = { NODE_V8_COVERAGE: '' }
  const server = startServer({ command: process.execPath, args: [values.cli, '-c', dir], env })
  try {
    await waitForBanner(port, 20_000)
    const { results, alive, dropped } = await runCrashCases(port, httpPort)
    for (const r of results) out(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}: ${r.reply.split('\n').at(-1)}\n`)
    out(`unhandled rejections logged and counted: ${dropped}\n`)
    const exited = server.child.exitCode !== null || server.child.signalCode !== null
    out(`process alive: ${alive && !exited}\n`)
    return results.every((r) => r.ok) && alive && !exited ? 0 : 1
  } finally {
    await server.stop()
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
