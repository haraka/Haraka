import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { parseEnv, promisify } from 'node:util'
import {
  bitString,
  boolean,
  buildCertificate,
  commonNameDn,
  extension,
  generateCertKey,
  OID,
  oid,
  sequence,
  subjectAltNameExtension,
  toPem,
} from '../../packages/kernel/suite/src/onboard/index.ts'
import { parseLogLine } from '../../tools/log-ids/index.ts'

/** Settings of the clients example, read from its config so the scripts and the server never disagree. */
export const repo = path.resolve(import.meta.dirname, '../..')
export const exampleConfig = path.join(import.meta.dirname, 'config')

const ADDRESSES = { alice: 'alice@suite.test', bob: 'bob@suite.test', operator: 'admin@suite.test' } as const
export type Login = { readonly user: string; readonly pass: string }
export type Logins = Readonly<Record<keyof typeof ADDRESSES, Login>>

/**
 * The example's logins. Passwords are generated at the first start and kept in `<work>/logins.json` (0600); the
 * tracked config holds `generated:<name>` in their place, so no running example has a published password.
 */
export function logins(t: Pick<Target, 'work'>): Logins {
  const file = path.join(t.work, 'logins.json')
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) as Logins
  // the directory is seeded once: new passwords would not match the ones it holds
  if (fs.existsSync(path.join(t.work, 'directory.sqlite')))
    throw new Error(`${t.work} has a directory.sqlite seeded without logins.json: remove ${t.work}/*.sqlite* to reseed`)
  const users = Object.fromEntries(
    Object.entries(ADDRESSES).map(([name, user]) => [name, { user, pass: randomBytes(18).toString('base64url') }]),
  ) as Logins
  fs.mkdirSync(t.work, { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(users, null, 2)}\n`, { mode: 0o600 })
  return users
}

/** The standard ports `standard-ports.sh on` redirects to the 58xxx listeners (iOS Mail syncs IMAPS only on 993). */
const STANDARD = { imaps: 993, submissions: 465, submission: 587, pop3s: 995, managesieve: 4190 } as const

/** The mail ports clients are told about: the standard ones once `standard-ports.sh on` marked the work dir. */
export function advertisedPorts(t: Target): typeof ports | (typeof ports & typeof STANDARD) {
  return t.mode === 'tailnet' && fs.existsSync(path.join(t.work, 'standard-ports')) ? { ...ports, ...STANDARD } : ports
}

export const MAILPIT = { container: 'c-clients-mailpit', smtp: 58525, ui: 58825 } as const

const ini = (file: string, section: string, key: string): string => {
  const text = fs.readFileSync(path.join(exampleConfig, file), 'utf8')
  let current = ''
  for (const line of text.split('\n')) {
    const head = /^\[(.+)\]\s*$/.exec(line)
    if (head) current = head[1] as string
    const kv = /^([\w.]+)\s*=\s*(.*)$/.exec(line)
    if (kv && current === section && kv[1] === key) return (kv[2] as string).trim()
  }
  throw new Error(`${file} [${section}] ${key} is not set`)
}
const portOf = (address: string) => Number(address.slice(address.lastIndexOf(':') + 1))

/**
 * The placeholder name (`me`) and addresses (http.ini) in the tracked config. `writeConfig` replaces them in every file:
 * listener sections and `me` are read raw, without `${env:…}` refs.
 */
const template = {
  host: fs.readFileSync(path.join(exampleConfig, 'me'), 'utf8').trim(),
  addrs: ini('http.ini', 'main', 'host'),
}
export const localEnvFile = path.join(import.meta.dirname, 'local.env')

/** This Mac on the tailnet: its name and the addresses every client-facing listener binds (comma-separated). */
export interface Tailnet {
  readonly host: string
  readonly addrs: string
}

/** HARAKA_CLIENTS_HOST and HARAKA_CLIENTS_ADDRS from the environment, else from the ignored `local.env`. */
export function tailnet(env: NodeJS.ProcessEnv = process.env, file = localEnvFile): Tailnet {
  const local = fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) : {}
  const host = env.HARAKA_CLIENTS_HOST ?? local.HARAKA_CLIENTS_HOST
  const addrs = env.HARAKA_CLIENTS_ADDRS ?? local.HARAKA_CLIENTS_ADDRS
  if (!host || !addrs)
    throw new Error(
      `set HARAKA_CLIENTS_HOST (this Mac's Tailscale name) and HARAKA_CLIENTS_ADDRS (its Tailscale addresses, ` +
        `comma-separated) in the environment or in ${path.relative(process.cwd(), file)} (docs/guide/real-clients.md)`,
    )
  return { host, addrs }
}
export const ports = {
  https: Number(ini('http.ini', 'main', 'port')),
  imaps: portOf(ini('imap.ini', 'listener', 'imaps')),
  imap: portOf(ini('imap.ini', 'listener', 'imap')),
  pop3s: portOf(ini('pop3.ini', 'listener', 'pop3s')),
  submissions: Number(ini('smtp.ini', 'listener:submissions', 'port')),
  submission: Number(ini('smtp.ini', 'listener:submission', 'port')),
  mx: Number(ini('smtp.ini', 'listener:mx', 'port')),
  managesieve: Number(ini('managesieve.ini', 'listener:managesieve', 'port')),
}

/**
 * Where the scripts reach the server. `tailnet`: the Tailscale name and its real certificate. `local` (the default): the same
 * config bound to loopback with a certificate for the name and `localhost` from a local CA.
 */
export interface Target extends Tailnet {
  readonly mode: 'tailnet' | 'local'
  /** The work directory: data, logs and certificates. */
  readonly work: string
  /** The config directory the server runs with. */
  readonly configDir: string
  /** Host name the scripts connect to; TLS checks the certificate against it. */
  readonly connect: string
  readonly base: string
  readonly certFile: string
  readonly keyFile: string
  /** The local CA a `local` run's certificate chains to. */
  readonly caFile: string
  readonly logFile: string
}

export function target(
  local = true,
  mac: Tailnet = local ? { ...template, addrs: '127.0.0.1,::1' } : tailnet(),
): Target {
  const work = path.join(repo, '.work', local ? 'clients-local' : 'clients')
  const connect = local ? 'localhost' : mac.host
  return {
    ...mac,
    mode: local ? 'local' : 'tailnet',
    work,
    configDir: path.join(work, 'config'),
    connect,
    base: `https://${connect}:${ports.https}`,
    certFile: path.join(work, 'tls', `${mac.host}.crt`),
    keyFile: path.join(work, 'tls', `${mac.host}.key`),
    caFile: path.join(work, 'tls', 'ca.crt'),
    logFile: path.join(work, 'haraka.log'),
  }
}

/** The example config with the target's name, addresses and passwords (and, for `local`, its work directory). */
export function writeConfig(t: Target, users: Logins): void {
  fs.mkdirSync(t.configDir, { recursive: true })
  for (const file of fs.readdirSync(exampleConfig)) {
    let text = fs.readFileSync(path.join(exampleConfig, file), 'utf8')
    text = text.replaceAll(template.addrs, t.addrs).replaceAll(template.host, t.host)
    for (const [name, login] of Object.entries(users)) text = text.replaceAll(`generated:${name}`, login.pass)
    if (t.mode === 'local') text = text.replaceAll('.work/clients/', '.work/clients-local/')
    fs.writeFileSync(path.join(t.configDir, file), text)
  }
}

const DAY = 86_400_000

/**
 * A local run: a local CA and a leaf it signs for the name and `localhost`. LibreSSL (macOS `/usr/bin/openssl`) takes no
 * CA:false self-signed certificate as a trust anchor. The CA key is discarded: a device that trusts `ca.crt` trusts
 * this leaf and nothing else. Both are made again when either is missing.
 */
export function localCert(t: Pick<Target, 'host' | 'certFile' | 'keyFile' | 'caFile'>): void {
  if (fs.existsSync(t.caFile) && fs.existsSync(t.certFile)) return
  const now = Date.now()
  const validity = { notBefore: now - DAY, notAfter: now + 365 * DAY }
  const caKey = generateCertKey()
  const caDn = commonNameDn(`Haraka clients local CA (${t.host})`)
  const ca = buildCertificate({
    issuerKey: caKey,
    issuer: caDn,
    subject: caDn,
    subjectKey: caKey,
    ...validity,
    extensions: [
      extension(OID.basicConstraints, true, sequence(boolean(true))),
      // keyCertSign, cRLSign (RFC 5280 §4.2.1.3)
      extension(OID.keyUsage, true, bitString(Uint8Array.of(0x06), 1)),
    ],
  })
  const key = generateCertKey()
  const leaf = buildCertificate({
    issuerKey: caKey,
    issuer: caDn,
    subject: commonNameDn(t.host),
    subjectKey: key,
    ...validity,
    extensions: [
      extension(OID.basicConstraints, true, sequence()),
      // digitalSignature
      extension(OID.keyUsage, true, bitString(Uint8Array.of(0x80), 7)),
      extension(OID.extKeyUsage, false, sequence(oid(OID.serverAuth))),
      subjectAltNameExtension([t.host, 'localhost']),
    ],
  })
  fs.mkdirSync(path.dirname(t.certFile), { recursive: true })
  fs.writeFileSync(t.keyFile, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  fs.writeFileSync(t.certFile, toPem(leaf))
  fs.writeFileSync(t.caFile, toPem(ca))
}

/** A local run trusts its CA for fetch, tsdav and the TLS sockets of this process. */
export function trustLocalCert(t: Target): void {
  if (t.mode === 'local') {
    tls.setDefaultCACertificates([...tls.getCACertificates('default'), fs.readFileSync(t.caFile, 'utf8')])
  }
}

/**
 * The Apple profile at `file` once `openssl smime` verifies its signature and chain: to the system roots, or to a local
 * run's CA. `-purpose any`: the signer is the TLS server certificate, whose extended key usage
 * is serverAuth alone (Let's Encrypt, `tailscale cert`); iOS accepts that, openssl's default S/MIME purpose does not.
 */
export async function verifyProfile(t: Pick<Target, 'mode' | 'caFile'>, file: string): Promise<string> {
  const args = ['smime', '-verify', '-purpose', 'any', '-inform', 'DER', '-in', file]
  if (t.mode === 'local') args.push('-CAfile', t.caFile)
  return (await promisify(execFile)('openssl', args)).stdout
}

export const basic = (l: Login) => `Basic ${Buffer.from(`${l.user}:${l.pass}`).toString('base64')}`

/**
 * A line-based client for SMTP, IMAP, POP3 and ManageSieve: `send` writes a line and resolves with the lines read up
 * to `until`; `starttls` upgrades in place.
 */
export class LineClient {
  #socket: net.Socket | tls.TLSSocket
  #buf = ''
  #lines: string[] = []
  #wake: (() => void) | null = null
  readonly #servername: string

  private constructor(socket: net.Socket | tls.TLSSocket, servername: string) {
    this.#socket = socket
    this.#servername = servername
    this.#attach(socket)
  }

  #attach(socket: net.Socket | tls.TLSSocket): void {
    socket.setEncoding('utf8')
    socket.on('data', (d: string) => {
      this.#buf += d
      let i = this.#buf.indexOf('\n')
      while (i >= 0) {
        this.#lines.push(this.#buf.slice(0, i).replace(/\r$/, ''))
        this.#buf = this.#buf.slice(i + 1)
        i = this.#buf.indexOf('\n')
      }
      this.#wake?.()
    })
    socket.on('error', () => undefined)
  }

  static async open(t: Target, port: number, secure: boolean): Promise<LineClient> {
    const socket = secure
      ? tls.connect({ host: t.connect, port, servername: t.host })
      : net.connect({ host: t.connect, port })
    await new Promise((resolve, reject) =>
      socket.once(secure ? 'secureConnect' : 'connect', resolve).once('error', reject),
    )
    return new LineClient(socket, t.host)
  }

  /** Lines up to and including the first that matches `until` (10 s at most). */
  async read(until: RegExp, ms = 10_000): Promise<string[]> {
    const out: string[] = []
    const deadline = Date.now() + ms
    for (;;) {
      const line = this.#lines.shift()
      if (line !== undefined) {
        out.push(line)
        if (until.test(line)) return out
        continue
      }
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${until} after ${JSON.stringify(out)}`)
      await new Promise<void>((resolve) => {
        this.#wake = resolve
        setTimeout(resolve, 200)
      })
    }
  }

  async send(line: string, until: RegExp, ms?: number): Promise<string[]> {
    this.#socket.write(`${line}\r\n`)
    return this.read(until, ms)
  }

  write(raw: string): void {
    this.#socket.write(raw)
  }

  async starttls(): Promise<void> {
    const secure = tls.connect({ socket: this.#socket as net.Socket, servername: this.#servername })
    await new Promise((resolve, reject) => secure.once('secureConnect', resolve).once('error', reject))
    this.#socket = secure
    this.#attach(secure)
  }

  close(): void {
    this.#socket.destroy()
  }
}

const smtpReply = /^\d{3} /

/** One message over submission (implicit TLS, AUTH PLAIN), or over the loopback MX without AUTH. */
export async function sendMail(
  t: Target,
  opts: { from: string; to: string[]; raw: string; login?: Login; port?: number },
): Promise<string> {
  const port = opts.port ?? ports.submissions
  // the MX listens on loopback only
  const c = await LineClient.open(opts.login ? t : { ...t, connect: '127.0.0.1' }, port, opts.login !== undefined)
  try {
    await c.read(smtpReply)
    await c.send(`EHLO clients.test`, smtpReply)
    if (opts.login) {
      const plain = Buffer.from(`\0${opts.login.user}\0${opts.login.pass}`).toString('base64')
      expectCode(await c.send(`AUTH PLAIN ${plain}`, smtpReply), '235')
    }
    expectCode(await c.send(`MAIL FROM:<${opts.from}>`, smtpReply), '250')
    for (const rcpt of opts.to) expectCode(await c.send(`RCPT TO:<${rcpt}>`, smtpReply), '250')
    expectCode(await c.send('DATA', smtpReply), '354')
    const body = opts.raw.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..')
    const done = await c.send(`${body}\r\n.`, smtpReply)
    expectCode(done, '250')
    await c.send('QUIT', smtpReply)
    return (done.at(-1) as string).slice(4)
  } finally {
    c.close()
  }
}

export function expectCode(lines: string[], code: string): void {
  const last = lines.at(-1) ?? ''
  if (!last.startsWith(code)) throw new Error(`expected ${code}, got ${lines.join(' | ')}`)
}

export function message(opts: { from: string; to: string; subject: string; body: string; extra?: string }): string {
  return [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@clients.test>`,
    'MIME-Version: 1.0',
    opts.extra ?? 'Content-Type: text/plain; charset=utf-8',
    '',
    opts.body,
  ].join('\r\n')
}

/** The text written to `file` since it was `offset` bytes long. */
export function logSince(file: string, offset: number): string {
  const fd = fs.openSync(file, 'r')
  try {
    const bytes = Buffer.alloc(Math.max(0, fs.fstatSync(fd).size - offset))
    fs.readSync(fd, bytes, 0, bytes.length, offset)
    return bytes.toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

/** The log lines of `text` that carry neither a connection (or transaction) id nor a process scope marker. */
export function unscopedLines(text: string): string[] {
  return text.split('\n').filter((line) => {
    const parsed = parseLogLine(line)
    return parsed.format === 'text' && parsed.ids === undefined && parsed.scope === undefined
  })
}
