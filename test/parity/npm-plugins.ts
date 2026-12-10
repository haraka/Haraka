import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

/**
 * Differential run of npm plugins: the same install root, config and SMTP session through Haraka v3.4.2 (bench/v3)
 * and through the v4 CLI. Results land in .work/parity-npm-plugins.json; docs/reference/v3-plugin-parity.md quotes them.
 *
 *   node test/parity/npm-plugins.ts <npm-root> [plugin ...]
 */

const repo = path.resolve(import.meta.dirname, '..', '..')
const v3Bin = path.join(repo, 'bench', 'v3', 'node_modules', 'Haraka', 'bin', 'haraka')
const v4Bin = path.join(repo, 'packages', 'kernel', 'haraka', 'src', 'cli.ts')
const V3_PORT = 37101
const V4_PORT = 37201

const CAPTURE = `
exports.register = function () {
  this.register_hook('queue', 'capture')
  this.register_hook('queue_outbound', 'capture')
}
exports.capture = function (next, connection) {
  next(OK, 'captured')
}
`

const MESSAGE = [
  'From: Sender <sender@gmail.com>',
  'To: User <user@test.com>',
  'Subject: parity check',
  'Date: Mon, 30 Nov 2026 12:00:00 +0000',
  'Message-ID: <parity-1@gmail.com>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b1"',
  '',
  '--b1',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Hello from the parity harness.',
  '--b1',
  'Content-Type: application/octet-stream; name="data.bin"',
  'Content-Disposition: attachment; filename="data.bin"',
  'Content-Transfer-Encoding: base64',
  '',
  'AAECAwQFBgcICQ==',
  '--b1--',
  '',
].join('\r\n')

export interface Run {
  readonly replies: string[]
  readonly problems: string[]
  readonly started: boolean
  /** The last log lines when the server did not start. */
  readonly tail: string[]
}

/** The reply codes: texts differ by design (v4 adds enhanced codes and drops the queue id from 250). */
export const codes = (replies: readonly string[]) => replies.map((r) => r.slice(0, 3))

async function waitPort(port: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.connect(port, '127.0.0.1')
      s.once('connect', () => {
        s.destroy()
        resolve(true)
      })
      s.once('error', () => resolve(false))
    })
    if (ok) return true
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}

async function smtpSession(port: number): Promise<string[]> {
  const socket = net.connect(port, '127.0.0.1')
  socket.setEncoding('utf8')
  let buf = ''
  const waiters: ((s: string) => void)[] = []
  const drain = () => {
    for (;;) {
      const m = /^(?:\d{3}-[^\n]*\n)*\d{3}(?: [^\n]*)?\n/.exec(buf)
      if (m === null || waiters.length === 0) return
      buf = buf.slice(m[0].length)
      ;(waiters.shift() as (s: string) => void)(m[0].replace(/\r\n/g, '\n').trimEnd())
    }
  }
  socket.on('data', (d: string) => {
    buf += d
    drain()
  })
  socket.on('error', () => undefined)
  const closed = new Promise<string>((resolve) => socket.once('close', () => resolve('<closed>')))
  const read = () =>
    Promise.race([
      new Promise<string>((resolve) => {
        waiters.push(resolve)
        drain()
      }),
      closed,
      new Promise<string>((resolve) => setTimeout(() => resolve('<timeout>'), 40_000)),
    ])
  const send = (line: string) => {
    const r = read()
    socket.write(`${line}\r\n`)
    return r
  }
  const out = [await read()]
  for (const cmd of ['EHLO parity.test', 'MAIL FROM:<sender@gmail.com>', 'RCPT TO:<user@test.com>', 'DATA']) {
    const r = await send(cmd)
    out.push(r)
    if (!/^[23]/.test(r)) break
  }
  if (out.at(-1)?.startsWith('354')) {
    const r = read()
    socket.write(`${MESSAGE}.\r\n`)
    out.push(await r)
  }
  out.push(await send('QUIT'))
  socket.destroy()
  return out
}

function writeConfig(root: string, plugin: string, version: 'v3' | 'v4') {
  const config = path.join(root, 'config')
  fs.mkdirSync(config, { recursive: true })
  const smtp =
    version === 'v3'
      ? `[main]\nlisten=127.0.0.1:${V3_PORT}\nnodes=0\n`
      : `[main]\nnodes=0\nhost_list=test.com\n[listener:mx]\nhost=127.0.0.1\nport=${V4_PORT}\ntls=none\n`
  const files: Record<string, string> = {
    'smtp.ini': smtp,
    'http.ini': version === 'v3' ? '' : '[main]\nenabled=false\n',
    me: 'mx.parity.test\n',
    host_list: 'test.com\n',
    plugins: `${plugin}\nrcpt_to.in_host_list\nparity_capture\n`,
    'log.ini': '[main]\nlevel=info\n',
  }
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(config, f), text)
  // v3 reads its greeting and limits from the connection.ini `haraka -i` writes
  fs.copyFileSync(path.join(path.dirname(v3Bin), '..', 'config', 'connection.ini'), path.join(config, 'connection.ini'))
  fs.mkdirSync(path.join(root, 'plugins'), { recursive: true })
  fs.writeFileSync(path.join(root, 'plugins', 'parity_capture.js'), CAPTURE)
}

const PROBLEM =
  /\b(CRIT|EMERG|ALERT|crit|emerg|alert|uncaught|Unhandled|TypeError|ReferenceError|Cannot find module|is not a function|failed to load|Loading plugin .* failed)\b/

async function runOne(root: string, plugin: string, version: 'v3' | 'v4'): Promise<Run> {
  writeConfig(root, plugin, version)
  const env = { ...process.env, HARAKA: root, NODE_V8_COVERAGE: '' }
  const args = version === 'v3' ? [v3Bin, '-c', root] : [v4Bin, '-c', root]
  const child: ChildProcess = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout?.on('data', (d) => {
    output += d
  })
  child.stderr?.on('data', (d) => {
    output += d
  })
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const port = version === 'v3' ? V3_PORT : V4_PORT
  const started = await Promise.race([waitPort(port, 20_000), exited.then(() => false)])
  const replies = started ? await smtpSession(port) : []
  await new Promise((r) => setTimeout(r, 300))
  child.kill('SIGKILL')
  await exited
  const problems = output
    .split('\n')
    .filter((l) => PROBLEM.test(l))
    .map((l) => l.replace(/^\S+ \S+ /, '').slice(0, 300))
  const tail = started ? [] : output.trim().split('\n').slice(-12)
  return { replies, problems: [...new Set(problems)].slice(0, 8), started, tail }
}

if (import.meta.main) {
  const [root = '', ...only] = process.argv.slice(2)
  const list = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'npm-plugins.json'), 'utf8')) as {
    name: string
    group: string
  }[]
  fs.mkdirSync(path.join(repo, '.work'), { recursive: true })
  const out = path.join(repo, '.work', 'parity-npm-plugins.json')
  const results: Record<string, unknown> = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : {}
  for (const { name, group } of list) {
    if (only.length && !only.includes(name)) continue
    const v3 = await runOne(root, name, 'v3')
    const v4 = await runOne(root, name, 'v4')
    const same = JSON.stringify(codes(v3.replies)) === JSON.stringify(codes(v4.replies))
    results[name] = { group, same, v3, v4 }
    process.stdout.write(`${same ? 'SAME' : 'DIFF'} ${name}\n`)
    fs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`)
  }
}
