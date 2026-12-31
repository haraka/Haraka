import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { waitFor } from '@haraka/testing'
import { createServer, definePlugin, type Server } from 'haraka'
import { registry } from '../src/v3/plugin.ts'
import { Client, tlsCert, tlsKey } from './support.ts'

/**
 * A v3 install the legacy loader reads (it reads HARAKA once, so one root per test process), with real v3 plugins from
 * test/fixtures/v3-corpus and this repository's own dependencies installed in its node_modules.
 */
export const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-v3-results-'))
const config = path.join(root, 'config')
const modules = path.join(root, 'node_modules')
const repo = path.join(import.meta.dirname, '..', '..', '..', '..')
const corpus = path.join(import.meta.dirname, 'fixtures', 'v3-corpus')
process.env.HARAKA = root
// the v3 config module caches each file per process; the tests rewrite them between servers
process.env.WITHOUT_CONFIG_CACHE = '1'
fs.mkdirSync(modules, { recursive: true })
fs.mkdirSync(path.join(root, 'plugins'))
fs.writeFileSync(path.join(root, 'package.json'), '{"name":"install","private":true}')

export const removeRoot = () => fs.rmSync(root, { recursive: true, force: true })

/** A package from this repository's node_modules: what `npm install` of a v3 plugin brings in with it. */
export function linkDependency(name: string, from = name): void {
  fs.symlinkSync(fs.realpathSync(path.join(repo, 'node_modules', from)), path.join(modules, name))
}

/** A v3 plugin given as source, installed as the npm package `haraka-plugin-<name>`. */
export function installNpmPlugin(name: string, source: string): void {
  installModule(`haraka-plugin-${name}`, source)
}

/** A v3 plugin of the corpus as the npm package `haraka-plugin-<name>`. */
export function installCorpusPlugin(name: string): void {
  fs.cpSync(path.join(corpus, `haraka-plugin-${name}`), path.join(modules, `haraka-plugin-${name}`), {
    recursive: true,
  })
}

export function uninstallCorpusPlugin(name: string): void {
  fs.rmSync(path.join(modules, `haraka-plugin-${name}`), { recursive: true, force: true })
}

/** A plain-file v3 plugin: `plugins/<name>.js`. */
export function installPlainPlugin(name: string, file = `${name}.js`): void {
  fs.copyFileSync(path.join(corpus, file), path.join(root, 'plugins', `${name}.js`))
}

/** A module the install's plugins require, as a CommonJS file. */
export function installModule(name: string, source: string): void {
  const dir = path.join(modules, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, main: 'index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), source)
}

/** The v3 core dependencies a corpus plugin requires by their v3 names. */
export function installV3Core(): void {
  linkDependency('haraka-dsn', '@haraka/dsn')
}

/** What a native plugin sees when the message is taken in place of the queue: the live results stores. */
export interface Taken {
  readonly session: { get(name: string): Readonly<Record<string, unknown>> | undefined }
  readonly txn: { get(name: string): Readonly<Record<string, unknown>> | undefined }
}
export const taken: Taken[] = []
const takeMessage = (ctx: {
  session: { results: Taken['session'] }
  txn: { results: Taken['txn'] & { add(name: string, input: object): void } }
}) => {
  // published after every result the message earned, so a subscriber that has seen it has seen them all
  ctx.txn.results.add('sentinel', { fail: 'done' })
  taken.push({ session: ctx.session.results, txn: ctx.txn.results })
  return { id: 'test' }
}
export const take = definePlugin({
  name: 'take',
  hooks: {
    queue: (ctx) => takeMessage(ctx),
    queue_outbound: (ctx) => takeMessage(ctx),
  },
})

export interface Files {
  /** `config/plugins` lines, in order; `take` is appended */
  readonly plugins: readonly string[]
  /** config files by name */
  readonly files: Readonly<Record<string, string>>
  /** the listener's `tls` mode */
  readonly tls?: 'none' | 'starttls' | 'implicit'
}

/** Writes config/ afresh and starts a server on port 0 with the tls fixture certificate. */
export async function serve(o: Files): Promise<{ server: Server; port: number }> {
  fs.rmSync(config, { recursive: true, force: true })
  fs.mkdirSync(config)
  taken.length = 0
  const files: Record<string, string> = {
    me: 'mx.test\n',
    'http.ini': '[main]\nenabled=false\n',
    'log.ini': `[main]\nlevel=${process.env.V3_RESULTS_LOG ?? 'emerg'}\n`,
    'smtp.ini': `[main]\nnodes=0\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=${o.tls ?? 'none'}\n`,
    plugins: `${[...o.plugins, 'take'].join('\n')}\n`,
    ...o.files,
  }
  if (o.tls !== undefined && o.tls !== 'none') {
    fs.writeFileSync(path.join(config, 'tls.key'), tlsKey)
    fs.writeFileSync(path.join(config, 'tls.crt'), tlsCert)
    files['tls.ini'] = `[main]\nkey=${path.join(config, 'tls.key')}\ncert=${path.join(config, 'tls.crt')}\n`
  }
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(config, name), text)
  const server = await createServer({ config: { dir: config, watch: false }, plugins: [take] })
  return { server, port: (await server.listen())[0]?.info.port ?? 0 }
}

/** A connection from a public address, which karma and haraka-plugin-rspamd check (they skip private ones, and RFC 5737 documentation ranges count as private); the same call shape as `Client`. */
export function injected(server: Server, ip = '8.8.4.4') {
  const conn = server.inject('mx', { ip, port: 12345 })
  const read = async () =>
    Buffer.from(await conn.read())
      .toString()
      .trimEnd()
  return {
    read,
    async send(line: string): Promise<string> {
      conn.write(`${line}\r\n`)
      return read()
    },
    end: () => conn.end(),
  }
}

export const b64 = (s: string) => Buffer.from(s).toString('base64')

/** One message through a connection that is already greeted: `MAIL`, `RCPT`, `DATA`; resolves with the final reply. */
export async function sendMessage(
  c: Pick<Client, 'send'>,
  from = 'a@sender.test',
  to = 'b@example.com',
  data = 'Subject: results\r\n\r\nbody',
): Promise<string> {
  await c.send(`MAIL FROM:<${from}>`)
  await c.send(`RCPT TO:<${to}>`)
  await c.send('DATA')
  return c.send(`${data}\r\n.`)
}

/** Connects, reads the banner and says EHLO; with `starttls` upgrades first (the greeting is sent again). */
export async function greeted(port: number, starttls = false): Promise<Client> {
  const c = await Client.connect(port)
  await c.read()
  await c.send('EHLO client.test')
  if (starttls) {
    await c.send('STARTTLS')
    await c.starttls()
    await c.send('EHLO client.test')
  }
  return c
}

export const hasRedis = spawnSync('redis-server', ['--version']).error === undefined
export const noRedis = hasRedis ? false : 'redis-server is not installed'

/** A throwaway redis-server on a free port, for the plugins that publish and subscribe to results. */
export async function redisServer(): Promise<{ port: number; stop(): Promise<void> }> {
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port
      s.close(() => resolve(p))
    })
  })
  const child = spawn(
    'redis-server',
    ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'],
    {
      stdio: 'ignore',
    },
  )
  await waitFor(
    () =>
      new Promise<boolean>((resolve) => {
        const s = net.connect(port, '127.0.0.1')
        s.once('connect', () => {
          s.destroy()
          resolve(true)
        })
        s.once('error', () => resolve(false))
      }),
    'redis-server to listen',
  )
  return {
    port,
    stop: async () => {
      // the shared client haraka-plugin-redis keeps in server.notes reconnects forever once the server is gone
      await (registry.server.notes as { redis?: { quit(): Promise<unknown> } }).redis?.quit()
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve())
        child.kill()
      })
    },
  }
}
