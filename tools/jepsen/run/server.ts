import { type ChildProcess, execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { promisify } from 'node:util'
import { withoutCoverage } from '../../../conformance/lib/spawn.ts'
import { waitForGreeting } from '../../lib/net.ts'

const repo = path.join(import.meta.dirname, '..', '..', '..')
const BIN = path.join(repo, 'packages', 'kernel', 'haraka', 'src', 'bin.ts')

export const USER = { login: 'alice@jep.test', password: 'alice-password-1' }

export interface ServerOptions {
  /** The install root; its `config/` and `data/` are created here. */
  readonly root: string
  readonly queue: 'fs' | 'sqlite'
  /** `deliver.ini [main] direct_local`: SMTP commits to the mail store before the 250 instead of queueing. */
  readonly directLocal: boolean
}

export interface Ports {
  readonly smtp: number
  readonly imap: number
  readonly http: number
}

/** Ports below the ephemeral range, so nothing bind(0)s one while the server is down between two starts. */
async function freePorts(n: number): Promise<number[]> {
  const ports: number[] = []
  while (ports.length < n) {
    const port = 20_000 + Math.floor(Math.random() * 12_000)
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.createServer()
      s.once('error', () => resolve(false))
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
    })
    if (ok && !ports.includes(port)) ports.push(port)
  }
  return ports
}

/**
 * One single-process Haraka install (smtp, deliver, imap over the SQLite store) in its own process group. Ports and
 * data stay the same across `start` calls, so a kill -9 and a start is a crash and a restart of the same server.
 */
export class ServerUnderTest {
  readonly ports: Ports
  readonly #o: ServerOptions
  #child: ChildProcess | undefined
  #starts = 0
  /** ms from spawn to both listeners greeting, per start. */
  readonly startupMs: number[] = []

  private constructor(o: ServerOptions, ports: Ports) {
    this.#o = o
    this.ports = ports
  }

  static async create(o: ServerOptions): Promise<ServerUnderTest> {
    const [smtp, imap, http] = (await freePorts(3)) as [number, number, number]
    const server = new ServerUnderTest(o, { smtp, imap, http })
    server.#writeConfig()
    return server
  }

  get logFile(): string {
    return path.join(this.#o.root, 'server.log')
  }

  get running(): boolean {
    return this.#child !== undefined && this.#child.exitCode === null && this.#child.signalCode === null
  }

  get pid(): number | undefined {
    return this.#child?.pid
  }

  #writeConfig(): void {
    const { root, queue, directLocal } = this.#o
    const config = path.join(root, 'config')
    fs.mkdirSync(config, { recursive: true })
    const files: Record<string, string> = {
      services: 'auth\nstore\nsmtp\ndeliver\noutbound\nimap\n',
      me: 'mail.jep.test\n',
      'log.ini': '[main]\nlevel=info\nformat=text\n',
      'smtp.ini': `[main]\nnodes=0\ndrain_timeout=2s\n[listener:mx]\nhost=127.0.0.1\nport=${this.ports.smtp}\ntls=none\nauth=none\nmax_connections_per_ip=0\n`,
      'imap.ini': `[main]\nlogin_requires_tls=false\n[listener]\nimap=127.0.0.1:${this.ports.imap}\nimaps=\n`,
      'http.ini': `[main]\nhost=127.0.0.1\nport=${this.ports.http}\n`,
      'auth.ini':
        '[main]\nplaintext_without_tls=true\n[directory]\npath=data/directory.sqlite\n[bootstrap]\naccounts=config/accounts.json\noperator=admin@jep.test\npassword=admin-password-1\n',
      'accounts.json': JSON.stringify({
        domains: ['jep.test'],
        accounts: [{ login: USER.login, password: USER.password }],
      }),
      'store.ini':
        '[main]\ndriver=sqlite\nblob=pack\n[processes]\ncount=0\n[sqlite]\ndir=data/accounts\n[pack]\ndir=data/blobs\n',
      'queue.ini': `[main]\nstore=${queue}\ndir=data/queue\n`,
      'deliver.ini': `[main]\ndirect_local=${directLocal}\n`,
    }
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(config, name), text)
  }

  /** Spawns the server and resolves once SMTP and IMAP both greet. */
  async start(): Promise<void> {
    const began = performance.now()
    const log = fs.openSync(this.logFile, 'a')
    fs.writeSync(log, `--- start ${++this.#starts} ${new Date().toISOString()}\n`)
    const child = spawn(process.execPath, [BIN, '-c', this.#o.root], {
      cwd: this.#o.root,
      env: withoutCoverage(process.env),
      detached: true,
      stdio: ['ignore', log, log],
    })
    fs.closeSync(log)
    this.#child = child
    const exited = new Promise<never>((_, reject) =>
      child.once('exit', (code, signal) => reject(new Error(`server exited during start (${code ?? signal})`))),
    )
    exited.catch(() => {})
    await Promise.race([
      Promise.all([waitForGreeting(this.ports.smtp, '220', 60_000), waitForGreeting(this.ports.imap, '* OK', 60_000)]),
      exited,
    ])
    this.startupMs.push(Math.round(performance.now() - began))
  }

  #signal(sig: NodeJS.Signals): void {
    if (this.#child?.pid === undefined) return
    try {
      process.kill(-this.#child.pid, sig)
    } catch {
      // the group is already gone
    }
  }

  async kill9(): Promise<void> {
    const child = this.#child
    if (!child || !this.running) return
    const gone = new Promise((resolve) => child.once('exit', resolve))
    this.#signal('SIGKILL')
    await gone
  }

  pause(): void {
    this.#signal('SIGSTOP')
  }

  resume(): void {
    this.#signal('SIGCONT')
  }

  /** SIGTERM and wait for the drain; SIGKILL when it takes more than 15 s. */
  async stop(): Promise<void> {
    const child = this.#child
    if (!child || !this.running) return
    const gone = new Promise((resolve) => child.once('exit', resolve))
    this.#signal('SIGCONT')
    this.#signal('SIGTERM')
    const timer = setTimeout(() => this.#signal('SIGKILL'), 15_000)
    await gone
    clearTimeout(timer)
    this.#signal('SIGKILL')
  }

  /** `haraka store verify`: the running server checks its accounts (UIDs, MODSEQs, quota counters, blobs). */
  async verify(): Promise<{ ok: boolean; output: string }> {
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [BIN, 'store', 'verify', '-c', this.#o.root], {
        env: withoutCoverage(process.env),
      })
      return { ok: true, output: stdout.trim() }
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message: string }
      return { ok: false, output: `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || e.message }
    }
  }
}
