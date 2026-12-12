import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { promisify } from 'node:util'
import { withoutCoverage } from '../../conformance/lib/spawn.ts'

const ROOT = path.join(import.meta.dirname, '..', '..')
/** This checkout's `haraka` command; it runs the suite too, as an installed `haraka` beside `haraka-suite` does. */
export const CHECKOUT_BIN = path.join(ROOT, 'packages', 'kernel', 'haraka', 'src', 'bin.ts')

// npm run passes npm_config_* (local prefix, global …) to its children; the installs here must not inherit them
export const env = withoutCoverage(
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toLowerCase().startsWith('npm_'))),
)
/** For a published package: Node does not strip types under node_modules, so a TypeScript file there must fail. */
export const publishedEnv = { ...env, NODE_OPTIONS: '--no-experimental-strip-types' }

export interface Result {
  readonly code: number
  readonly out: string
}

export async function exec(command: string, args: readonly string[], cwd: string, e = env): Promise<Result> {
  try {
    const { stdout, stderr } = await promisify(execFile)(command, args, { cwd, env: e, maxBuffer: 16 << 20 })
    return { code: 0, out: stdout + stderr }
  } catch (err) {
    const x = err as { code: number; stdout: string; stderr: string }
    return { code: x.code, out: x.stdout + x.stderr }
  }
}

/** Why the npm registry cannot be used, or undefined when it answers. */
export async function registryProblem(cwd: string): Promise<string | undefined> {
  // a registry that drops packets hangs npm for minutes: --fetch-timeout does not bound the TCP connect
  return promisify(execFile)('npm', ['ping', '--fetch-retries=0'], { cwd, env, timeout: 15_000 }).then(
    () => undefined,
    (err: Error & { stderr?: string }) =>
      `the npm registry is unreachable (${err.stderr?.split('\n').find((l) => l.startsWith('npm error')) ?? err.message.split('\n')[0]})`,
  )
}

/** `npm install <specs>` into `dir` (made a private package); returns the installed version of the first spec. */
export async function npmInstall(dir: string, ...specs: string[]): Promise<string> {
  fs.mkdirSync(dir, { recursive: true })
  if (!fs.existsSync(path.join(dir, 'package.json')))
    fs.writeFileSync(path.join(dir, 'package.json'), '{"private":true}\n')
  const r = await exec('npm', ['install', ...specs, '--no-audit', '--no-fund', '--update-notifier=false'], dir)
  assert.equal(r.code, 0, r.out)
  const name = (specs[0] as string).replace(/(?<=.)@.*$/, '')
  return JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8')).version
}

/** Sets every listener in the config files on port 0, so the OS picks free ones. */
export function ephemeralPorts(configDir: string): void {
  for (const file of fs.globSync(path.join(configDir, '*.ini'))) {
    const text = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(
      file,
      text.replace(/^(port=|\w+=127\.0\.0\.1:)\d+$/gm, (_, key) => `${key}0`),
    )
  }
}

export interface Running {
  /** Listener name to port, from the ready line. */
  readonly ports: Readonly<Record<string, number>>
  /** The match of `ready`. */
  readonly ready: RegExpExecArray
  readonly output: () => string
  /** SIGTERM; resolves with the exit code. */
  readonly stop: () => Promise<number | null>
}

/**
 * Runs a server until `ready` matches its output; each `name=host:port` pair in the match is a listener. A server
 * that exits first rejects with its output.
 */
export function startServer(
  command: string,
  args: readonly string[],
  e: NodeJS.ProcessEnv,
  ready: RegExp,
  timeoutMs = 60_000,
): Promise<Running> {
  const child = spawn(command, args, { env: e, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)))
  const stop = async () => {
    child.kill('SIGTERM')
    return exited
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`not ready after ${timeoutMs} ms:\n${output}`))
    }, timeoutMs)
    const read = (chunk: Buffer) => {
      output += chunk
      const m = ready.exec(output)
      if (!m) return
      clearTimeout(timer)
      const ports = Object.fromEntries([...m[0].matchAll(/(\w[\w-]*)=[^\s=]+:(\d+)/g)].map((p) => [p[1], Number(p[2])]))
      resolve({ ports, ready: m, output: () => output, stop })
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`the server exited (${code}) before it was ready:\n${output}`))
    })
  })
}

export async function eventually<T>(
  what: string,
  fn: () => Promise<T | null | undefined | false>,
  ms = 30_000,
): Promise<T> {
  const end = Date.now() + ms
  let last: unknown
  while (Date.now() < end) {
    const v = await fn().catch((err: unknown) => {
      last = err
      return null
    })
    if (v !== null && v !== undefined && v !== false) return v
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`timed out: ${what}${last ? ` (last error: ${last})` : ''}`)
}

export interface Tls {
  readonly ca: string
  readonly servername: string
}

/** A line client for SMTP, IMAP and ManageSieve: plain or implicit TLS, with an in-place STARTTLS upgrade. */
export class LineClient {
  private buf = ''
  private closed = false
  private socket: net.Socket
  private readonly tlsOpts: Tls | undefined

  private constructor(socket: net.Socket, tlsOpts: Tls | undefined) {
    this.socket = socket
    this.tlsOpts = tlsOpts
    this.listen()
  }

  static async connect(port: number, tlsOpts?: Tls, implicit = false): Promise<LineClient> {
    const socket =
      implicit && tlsOpts
        ? tls.connect({ host: '127.0.0.1', port, ...tlsOpts })
        : net.connect({ host: '127.0.0.1', port })
    await new Promise<void>((resolve, reject) => {
      socket.once(implicit ? 'secureConnect' : 'connect', () => resolve())
      socket.once('error', reject)
    })
    return new LineClient(socket, tlsOpts)
  }

  private listen() {
    this.socket.setEncoding('latin1')
    this.socket.on('data', (d: string) => {
      this.buf += d
    })
    this.socket.on('close', () => {
      this.closed = true
    })
    this.socket.on('error', () => {})
  }

  write(data: string) {
    this.socket.write(data, 'latin1')
  }

  send(line: string) {
    this.write(`${line}\r\n`)
  }

  async until(re: RegExp, ms = 20_000): Promise<string> {
    const end = Date.now() + ms
    for (;;) {
      const m = re.exec(this.buf)
      if (m) {
        const text = this.buf.slice(0, m.index + m[0].length)
        this.buf = this.buf.slice(m.index + m[0].length)
        return text
      }
      if (this.closed || Date.now() > end) throw new Error(`waiting for ${re}; got ${JSON.stringify(this.buf)}`)
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  async smtp(line: string | null): Promise<string> {
    if (line !== null) this.send(line)
    return this.until(/^\d{3} .*\r\n/m)
  }

  async imap(tag: string, command: string): Promise<string> {
    this.send(`${tag} ${command}`)
    return this.until(new RegExp(`^${tag} (OK|NO|BAD)[^\\r]*\\r\\n`, 'm'))
  }

  async starttls(): Promise<void> {
    assert.ok(this.tlsOpts, 'STARTTLS needs the CA')
    this.socket.removeAllListeners('data')
    const secure = tls.connect({ socket: this.socket, ...this.tlsOpts })
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', () => resolve())
      secure.once('error', reject)
    })
    this.socket = secure
    this.buf = ''
    this.listen()
  }

  close() {
    this.socket.destroy()
  }
}

export interface Envelope {
  readonly from: string
  readonly to: readonly string[]
  readonly auth?: { readonly user: string; readonly pass: string }
}

/**
 * One SMTP transaction of `message` (CRLF lines, dot-stuffed here); returns the end-of-data reply. With `tlsOpts`
 * it starts TLS first; with `auth`, AUTH PLAIN.
 */
export async function smtpSend(port: number, env: Envelope, message: string, tlsOpts?: Tls): Promise<string> {
  const c = await LineClient.connect(port, tlsOpts)
  try {
    assert.match(await c.smtp(null), /^220 /m)
    await c.smtp('EHLO client.example.com')
    if (tlsOpts) {
      assert.match(await c.smtp('STARTTLS'), /^220 /m)
      await c.starttls()
      await c.smtp('EHLO client.example.com')
    }
    if (env.auth) {
      const plain = Buffer.from(`\0${env.auth.user}\0${env.auth.pass}`).toString('base64')
      assert.match(await c.smtp(`AUTH PLAIN ${plain}`), /^235 /m)
    }
    assert.match(await c.smtp(`MAIL FROM:<${env.from}>`), /^250 /m)
    for (const to of env.to) assert.match(await c.smtp(`RCPT TO:<${to}>`), /^250 /m, to)
    assert.match(await c.smtp('DATA'), /^354 /m)
    c.write(`${message.replace(/\r\n$/, '').replace(/^\./gm, '..')}\r\n.\r\n`)
    const reply = await c.smtp(null)
    await c.smtp('QUIT').catch(() => '')
    return reply
  } finally {
    c.close()
  }
}

export interface Mail {
  readonly from: string
  readonly to: string
  readonly subject: string
  readonly messageId: string
  readonly body?: string
}

export const rfc5322 = (m: Mail, headers = ''): string =>
  `From: <${m.from}>\r\nTo: <${m.to}>\r\nSubject: ${m.subject}\r\nMessage-ID: <${m.messageId}>\r\n` +
  `Date: ${new Date().toUTCString()}\r\n${headers}\r\n${m.body ?? `${m.subject}\r\n`}`

export interface HttpReply {
  readonly status: number
  readonly body: Buffer
  readonly text: string
}

/** An HTTPS request to 127.0.0.1:`port` for the host `tlsOpts.servername`. */
export function request(
  port: number,
  tlsOpts: Tls,
  method: string,
  pathname: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathname,
        ...tlsOpts,
        agent: false,
        headers: {
          host: tlsOpts.servername,
          ...(body !== undefined && { 'content-type': 'application/json' }),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const b = Buffer.concat(chunks)
          resolve({ status: res.statusCode ?? 0, body: b, text: b.toString('utf8') })
        })
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

export const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
