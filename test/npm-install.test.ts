import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { withoutCoverage } from '../conformance/lib/spawn.ts'
import { lazyValkey } from '../conformance/lib/valkey.ts'
import { workspaceDirs } from '../tools/lib/workspaces.ts'
import { tmpDir, writeTree } from './support/tmp.ts'

/**
 * Real npm installs of the `haraka` and `haraka-suite` tarballs into empty prefixes. `npm pack` packs every published
 * workspace package in a copy of the workspace, so through its own prepack (tools/prepack.ts). The workspace packages
 * are not on the registry: a local registry serves the packed ones, from their packed manifests, and redirects every
 * other name to the npm registry. The installed commands run with type stripping off, so a TypeScript file left on the
 * runtime path fails them.
 */

const ROOT = path.join(import.meta.dirname, '..')
const run = promisify(execFile)

// npm run ci passes npm_config_* (local prefix, global …) to its children; the installs here must not inherit them
const env = withoutCoverage(
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toLowerCase().startsWith('npm_'))),
)
// replaces NODE_OPTIONS too: the coverage run's kill guard there is TypeScript
const runtime = { ...env, NODE_OPTIONS: '--no-experimental-strip-types' }

interface Result {
  readonly code: number
  readonly out: string
}

async function exec(env: NodeJS.ProcessEnv, cwd: string, command: string, args: string[]): Promise<Result> {
  try {
    const { stdout, stderr } = await run(command, args, { cwd, env, maxBuffer: 16 << 20 })
    return { code: 0, out: stdout + stderr }
  } catch (err) {
    const e = err as { code: number; stdout: string; stderr: string }
    return { code: e.code, out: e.stdout + e.stderr }
  }
}

const sh = (cwd: string, command: string, ...args: string[]) => exec(runtime, cwd, command, args)

const npm = (cwd: string, ...args: string[]) =>
  exec(env, cwd, 'npm', [
    ...args,
    ...(args.includes('--prefer-online') ? [] : ['--prefer-offline']),
    '--no-audit',
    '--no-fund',
    '--update-notifier=false',
  ])

/**
 * Runs `fn` over `items`, as many at a time as there are CPUs: one tsc per package at once would exhaust memory. A
 * failure stops new items and rejects once the running ones end, so no pack writes into the removed stage.
 */
async function eachParallel<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      try {
        await fn(item)
      } catch (err) {
        queue.length = 0
        throw err
      }
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: os.availableParallelism() }, worker))
  const failed = settled.find((r) => r.status === 'rejected')
  if (failed) throw failed.reason
}

/** The strings in an `exports` or `bin` tree. */
const targets = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : v !== null && typeof v === 'object' ? Object.values(v).flatMap(targets) : []

type Manifest = Record<string, unknown> & { readonly name: string; readonly version: string }

interface Packed {
  readonly tarball: string
  readonly manifest: Manifest
  /** The paths in the tarball, without its `package/` prefix. */
  readonly files: readonly string[]
}

const readManifest = (file: string): Manifest => JSON.parse(fs.readFileSync(file, 'utf8'))

/**
 * Packs every workspace package not marked private with `npm pack` into `tarballs`, from a copy of the workspace in
 * `stage`. The stage is inside the repository so the copy resolves the repository's node_modules: through a symlink to
 * it, tsc cannot name its types in the emitted declarations (TS2883). The stage's own node_modules links each workspace
 * package to its copy, so a package and one that imports it back (`haraka` and `@haraka/smtp`) build against one copy
 * of each: branded types of two copies do not match.
 */
async function packWorkspace(stage: string, tarballs: string): Promise<Map<string, Packed>> {
  fs.mkdirSync(tarballs)
  for (const file of ['package.json', '.gitignore', 'tsconfig.json', 'tsconfig.build.json', 'tools'])
    fs.cpSync(path.join(ROOT, file), path.join(stage, file), { recursive: true })
  const dirs = workspaceDirs(ROOT)
  for (const dir of dirs) {
    const built = ['dist', 'ui-dist'].map((d) => path.join(ROOT, dir, d))
    fs.cpSync(path.join(ROOT, dir), path.join(stage, dir), { recursive: true, filter: (src) => !built.includes(src) })
    const link = path.join(stage, 'node_modules', readManifest(path.join(ROOT, dir, 'package.json')).name)
    fs.mkdirSync(path.dirname(link), { recursive: true })
    fs.symlinkSync(path.join(stage, dir), link)
  }
  const packed = new Map<string, Packed>()
  const published = dirs.filter((dir) => !readManifest(path.join(ROOT, dir, 'package.json')).private)
  await eachParallel(published, async (dir) => {
    const { name, version } = readManifest(path.join(ROOT, dir, 'package.json'))
    const r = await npm(path.join(stage, dir), 'pack', '--pack-destination', tarballs)
    assert.equal(r.code, 0, `${dir}: ${r.out}`)
    const tarball = path.join(tarballs, `${name.replace('@', '').replace('/', '-')}-${version}.tgz`)
    const list = await sh(tarballs, 'tar', '-tzf', tarball)
    const manifest = await sh(tarballs, 'tar', '-xzOf', tarball, 'package/package.json')
    packed.set(name, {
      tarball,
      manifest: JSON.parse(manifest.out),
      files: list.out
        .split('\n')
        .filter(Boolean)
        .map((f) => f.replace(/^package\//, '')),
    })
  })
  return packed
}

/** A version of a package the local registry serves, published at `time` (unset: no publish time listed). */
interface Release {
  readonly packed: Packed
  readonly time?: string
}

/**
 * An npm registry with the `packed` packages and the `releases`, redirecting every other request to the npm registry.
 * It reads `releases` at each request, so a test can add to it.
 */
async function registry(
  packed: ReadonlyMap<string, Packed>,
  releases: ReadonlyMap<string, readonly Release[]>,
): Promise<{ readonly url: string; readonly close: () => void }> {
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(req.url ?? '/')
    const name = pathname.slice(1)
    const pkg = packed.get(name)
    const listed = pkg === undefined ? releases.get(name) : [{ packed: pkg }]
    const tarball = [...packed.values(), ...[...releases.values()].flat().map((r) => r.packed)].find(
      (p) => pathname === `/-/${path.basename(p.tarball)}`,
    )
    // no-store: a packument npm cached under a reused port would name an older tarball
    const headers = { 'cache-control': 'no-store' }
    if (listed) {
      const versions: Record<string, unknown> = {}
      const time: Record<string, string> = {}
      for (const { packed: p, time: published } of listed) {
        const integrity = `sha512-${createHash('sha512').update(fs.readFileSync(p.tarball)).digest('base64')}`
        versions[p.manifest.version] = {
          ...p.manifest,
          dist: { tarball: `${url}/-/${path.basename(p.tarball)}`, integrity },
        }
        if (published) time[p.manifest.version] = published
      }
      const latest = (listed.at(-1) as Release).packed.manifest.version
      const packument = { name, 'dist-tags': { latest }, versions, time }
      res.writeHead(200, { ...headers, 'content-type': 'application/json' }).end(JSON.stringify(packument))
    } else if (tarball) {
      res
        .writeHead(200, { ...headers, 'content-type': 'application/octet-stream' })
        .end(fs.readFileSync(tarball.tarball))
    } else {
      res.writeHead(302, { location: `https://registry.npmjs.org${req.url}` }).end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, close: () => server.close() }
}

/** GET over TLS from the install's own (self-signed) certificate. */
function get(port: number, pathname: string, ca: string): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const host = 'mail.example.test'
    https
      .get(
        { host: '127.0.0.1', port, path: pathname, ca, servername: host, headers: { host }, agent: false },
        (res) => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => (body += chunk))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
        },
      )
      .on('error', reject)
  })
}

/** The replies of the server on `port`: its greeting, then one per command, each sent after the previous reply. */
function converse(port: number, commands: readonly string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    const replies: string[] = []
    let reply = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      reply += chunk
      // RFC 5321 §4.2.1: the last line of a reply has a space after its code
      if (!/(^|\n)\d{3} [^\n]*\n$/.test(reply)) return
      replies.push(reply)
      reply = ''
      const next = commands[replies.length - 1]
      if (next === undefined) {
        socket.destroy()
        resolve(replies)
      } else socket.write(`${next}\r\n`)
    })
    socket.once('error', reject)
  })
}

describe('npm installs of haraka and haraka-suite', { timeout: 280_000 }, () => {
  const work = tmpDir('npm-install')
  const stage = tmpDir('npm-install', path.join(ROOT, '.work'))
  const valkey = lazyValkey('haraka-v4-npm-install-valkey')
  let packed = new Map<string, Packed>()
  const releases = new Map<string, Release[]>()
  let local: { readonly url: string; readonly close: () => void } | undefined
  let haraka = ''
  let suite = ''
  // `@latest` installs revalidate (a cached packument older than a fresh plugin release resolves a version it lacks)
  // and skip releases younger than an hour: npm lists one minutes before its tarball is served (a 404 meanwhile)
  const anHourAgo = new Date(Date.now() - 3_600_000).toISOString()
  const install = (cwd: string, ...args: string[]) =>
    npm(
      cwd,
      'install',
      ...args,
      `--registry=${local?.url}`,
      ...(args.some((a) => a.endsWith('@latest')) ? ['--prefer-online', `--before=${anHourAgo}`] : []),
    )
  const global = (prefix: string, ...args: string[]) =>
    install(work, ...args, '-g', '--prefix', path.join(work, prefix))
  const bin = (prefix: string, name: string, cwd: string, ...args: string[]) =>
    sh(cwd, path.join(work, prefix, 'bin', name), ...args)

  /** quickstart, then commands that load the suite: its services and plugins, and the directory. */
  async function suiteWorks(command: string, haraka: (...args: string[]) => Promise<Result>) {
    const help = await haraka('--help')
    assert.match(help.out, new RegExp(`^ {2}${command} quickstart <domain>`, 'm'))
    const qs = await haraka('quickstart', 'example.test', '--dir', 'q', '--no-doctor', '--listen', '127.0.0.1')
    assert.equal(qs.code, 0, qs.out)
    assert.match((await haraka('config', 'check', '-c', 'q')).out, /^config OK/)
    assert.match((await haraka('auth', '-c', 'q', 'user', 'list')).out, /^admin@example\.test\t/)
  }

  /**
   * Starts the installed server on the install `root`, every listener in the `inis` files on port 0; resolves with the
   * port `ready` names.
   */
  async function serve(
    bin: string,
    root: string,
    ready: RegExp,
    inis = '*.ini',
  ): Promise<{ readonly port: number; readonly stop: () => Promise<void> }> {
    for (const file of fs.globSync(path.join(root, 'config', inis))) {
      fs.writeFileSync(
        file,
        fs.readFileSync(file, 'utf8').replace(/^(port=|\w+=127\.0\.0\.1:)\d+$/gm, (_, key) => `${key}0`),
      )
    }
    const child = spawn(bin, ['-c', root], { env: runtime, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const exited = new Promise((resolve) => child.once('exit', resolve))
    const port = new Promise<number>((resolve, reject) => {
      const read = (chunk: Buffer) => {
        output += chunk
        const m = ready.exec(output)
        if (m) resolve(Number(m[1]))
      }
      child.stdout.on('data', read)
      child.stderr.on('data', read)
      child.once('exit', (code) => reject(new Error(`the server exited (${code}): ${output}`)))
    })
    const stop = async () => {
      child.kill('SIGTERM')
      await exited
    }
    return { port: await port, stop }
  }

  before(async () => {
    // a registry that drops packets hangs npm for minutes: --fetch-timeout does not bound the TCP connect
    const unreachable = await run('npm', ['ping', '--fetch-retries=0'], { cwd: work, env, timeout: 15_000 }).then(
      () => '',
      (err) => `${err.message}\n${err.stdout}${err.stderr}`,
    )
    if (unreachable)
      throw new Error(`the npm registry is unreachable; the installs fetch third-party packages:\n${unreachable}`)
    packed = await packWorkspace(stage, path.join(work, 'tarballs'))
    local = await registry(packed, releases)
    haraka = packed.get('haraka')?.tarball as string
    suite = packed.get('haraka-suite')?.tarball as string
  })

  after(async () => {
    local?.close()
    await valkey.stop()
  })

  it('every published package packs dist/ and no TypeScript source, its entry points and dependencies as published', () => {
    const problems: string[] = []
    for (const [name, { manifest, files }] of packed) {
      const has = new Set(files)
      const { exports, bin, main, types, dependencies } = manifest as Record<string, unknown>
      for (const target of [exports, bin, main, types].flatMap(targets)) {
        if (!target.startsWith('./dist/') || !has.has(target.slice(2))) problems.push(`${name}: ${target}`)
      }
      if (!has.has('dist/index.d.ts')) problems.push(`${name}: no dist/index.d.ts`)
      for (const file of files) if (/^src\/|(?<!\.d)\.ts$/.test(file)) problems.push(`${name}: ${file}`)
      for (const [dep, spec] of Object.entries((dependencies ?? {}) as Record<string, string>))
        if (packed.has(dep) && spec !== packed.get(dep)?.manifest.version) problems.push(`${name}: ${dep}@${spec}`)
    }
    assert.deepEqual(problems, [])
    for (const app of ['webmail', 'admin-ui'])
      assert.ok(
        packed.get('haraka-suite')?.files.includes(`ui-dist/${app}/index.html`),
        `haraka-suite ships ${app} built`,
      )
  })

  it('haraka alone: haraka -i writes an install that runs an npm v3 plugin from dist/; a suite command names haraka-suite', async () => {
    assert.equal((await global('mta', haraka)).code, 0)
    assert.deepEqual(fs.readdirSync(path.join(work, 'mta', 'bin')), ['haraka'])
    assert.equal(
      (await bin('mta', 'haraka', work, '--version')).out,
      `haraka ${packed.get('haraka')?.manifest.version}\n`,
    )
    assert.doesNotMatch((await bin('mta', 'haraka', work, '--help')).out, /quickstart/)
    const auth = await bin('mta', 'haraka', work, 'auth')
    assert.equal(auth.code, 2)
    assert.match(auth.out, /^haraka auth is a haraka-suite command: install haraka-suite/)
    const root = path.join(work, 'mta-install')
    const missing = await bin('mta', 'haraka', work, '-c', root)
    assert.equal(missing.code, 1)
    assert.match(missing.out, new RegExp(`\\(haraka -i ${root} writes one\\)`))
    assert.equal((await bin('mta', 'haraka', work, '-i', root)).code, 0)
    // haraka installs the npm plugins v3 installed with itself, so a v3 install's config/plugins keeps finding them
    fs.appendFileSync(path.join(root, 'config', 'plugins'), 'access\n')
    assert.match((await bin('mta', 'haraka', work, '-o', '-c', root)).out, /^access\s+legacy\s+haraka-plugin-access$/m)
    // relayed mail: the plugin's relay_acl_allow makes the session relaying
    assert.equal((await install(root, 'haraka-plugin-relay@1.0.3')).code, 0)
    fs.appendFileSync(path.join(root, 'config', 'plugins'), 'relay\n')
    fs.writeFileSync(path.join(root, 'config', 'relay_acl_allow'), '127.0.0.1/32\n')
    const server = await serve(path.join(work, 'mta', 'bin', 'haraka'), root, /listening: smtp=\S+:(\d+)/, 'smtp.ini')
    try {
      const replies = await converse(server.port, ['EHLO client.test', 'MAIL FROM:<>', 'RCPT TO:<rcpt@example.org>'])
      assert.deepEqual(
        replies.map((r) => r.slice(0, 4)),
        ['220 ', '250-', '250 ', '250 '],
        replies.join(''),
      )
    } finally {
      await server.stop()
    }
  })

  it('haraka alone installs no haraka-plugin-syslog: a v3 config/plugins line syslog names its npm install', async () => {
    // its install script compiles a native addon where the package ships no prebuilt one
    const installed = (name: string) =>
      fs.globSync(`**/node_modules/${name}/package.json`, { cwd: path.join(work, 'mta', 'lib', 'node_modules') })
    assert.deepEqual(installed('haraka-plugin-syslog'), [])
    assert.notDeepEqual(installed('haraka-plugin-access'), [])
    const root = path.join(work, 'syslog-install')
    assert.equal((await bin('mta', 'haraka', work, '-i', root)).code, 0)
    fs.appendFileSync(path.join(root, 'config', 'plugins'), 'syslog\n')
    const check = await bin('mta', 'haraka', work, 'config', 'check', '-c', root)
    assert.equal(check.code, 1, check.out)
    assert.match(
      check.out,
      /^error: plugin syslog: plugin syslog not found in \S+ or node_modules: run npm install haraka-plugin-syslog in the install directory$/m,
    )
  })

  it('one node_modules for haraka and a project: the npm plugins its package.json names run, haraka hoisted ones do not', async () => {
    const project = path.join(work, 'site')
    writeTree(project, { 'package.json': '{"name":"site","private":true}\n' })
    const installed = await install(project, haraka)
    assert.equal(installed.code, 0, installed.out)
    const plugin = (name: string) => ({
      [`node_modules/haraka-plugin-${name}/package.json`]: `{"name":"haraka-plugin-${name}","main":"index.js"}\n`,
      [`node_modules/haraka-plugin-${name}/index.js`]: `exports.hook_rcpt = function (next, connection, params) {
  if (params[0].user === '${name}') return next(DENY, 'the ${name} plugin says no')
  next()
}
`,
    })
    // npm installed haraka-plugin-spf for haraka-plugin-bounce alone; the project's own package.json names the others
    assert.ok(fs.existsSync(path.join(project, 'node_modules', 'haraka-plugin-spf', 'package.json')))
    const manifest = readManifest(path.join(project, 'package.json')) as Manifest & {
      dependencies: Record<string, string>
    }
    writeTree(project, {
      ...plugin('arc'),
      ...plugin('dkim'),
      'package.json': JSON.stringify({
        ...manifest,
        dependencies: { ...manifest.dependencies, 'haraka-plugin-arc': '*', 'haraka-plugin-dkim': '*' },
      }),
    })
    // the project's own haraka, as `npx haraka` runs it
    const harakaBin = path.join(project, 'node_modules', '.bin', 'haraka')
    assert.equal((await sh(project, harakaBin, '-i', project)).code, 0)
    fs.appendFileSync(path.join(project, 'config', 'plugins'), 'arc\ndkim\nspf\n')
    const listed = await sh(project, harakaBin, '-o', '-c', project)
    assert.match(listed.out, /^arc\s+legacy\s+node_modules\/haraka-plugin-arc$/m)
    assert.match(listed.out, /^dkim\s+legacy\s+node_modules\/haraka-plugin-dkim$/m)
    assert.match(listed.out, /^spf\s+native\s+built-in$/m)
    const server = await serve(harakaBin, project, /listening: smtp=\S+:(\d+)/, 'smtp.ini')
    try {
      const replies = await converse(server.port, [
        'EHLO client.test',
        'MAIL FROM:<>',
        'RCPT TO:<arc@example.org>',
        'RCPT TO:<dkim@example.org>',
      ])
      assert.deepEqual(
        replies.slice(3).map((r) => r.trim()),
        ['550 5.7.1 the arc plugin says no', '550 5.7.1 the dkim plugin says no'],
        replies.join(''),
      )
    } finally {
      await server.stop()
    }
  })

  // v3's plugins converted to ES modules (2.0.0, uribl 3.0.0); greylist and known-senders need Redis at init
  it('haraka alone runs the ES module npm plugins from npm through its v3 layer, as v3 does', async () => {
    const plugins = ['attachment', 'dns-list', 'fcrdns', 'geoip', 'greylist', 'helo.checks', 'known-senders', 'uribl']
    const root = path.join(work, 'esm-install')
    assert.equal((await bin('mta', 'haraka', work, '-i', root)).code, 0)
    const installed = await install(root, ...plugins.map((p) => `haraka-plugin-${p}@latest`))
    assert.equal(installed.code, 0, installed.out)
    const redis = await valkey.get()
    writeTree(root, {
      'config/plugins': `${plugins.join('\n')}\nrcpt_to.in_host_list\nresults_dump\n`,
      'config/host_list': 'test.com\n',
      'config/redis.ini': `[server]\nhost=127.0.0.1\nport=${redis.port}\n[opts]\npassword=${redis.password}\n`,
      'plugins/results_dump.js': [
        "const fs = require('node:fs')",
        "const path = require('node:path')",
        'exports.hook_queue = function (next, connection) {',
        `  const names = ${JSON.stringify(plugins)}`,
        '  const found = names.filter((n) => connection.results.get(n) || connection.transaction.results.get(n))',
        "  fs.writeFileSync(path.join(process.env.HARAKA, 'results.json'), JSON.stringify(found))",
        "  next(OK, 'dumped')",
        '}',
      ].join('\n'),
    })
    const listed = await bin('mta', 'haraka', work, '-o', '-c', root)
    for (const p of plugins)
      assert.match(listed.out, new RegExp(`^${p}\\s+legacy\\s+node_modules/haraka-plugin-${p}$`, 'm'))
    const server = await serve(path.join(work, 'mta', 'bin', 'haraka'), root, /listening: smtp=\S+:(\d+)/, 'smtp.ini')
    try {
      const message = [
        'From: <a@gmail.com>',
        'Subject: parity',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="b1"',
        '',
        '--b1',
        'Content-Type: text/plain',
        '',
        'see http://example.com/',
        '--b1',
        'Content-Type: application/octet-stream; name="data.bin"',
        'Content-Disposition: attachment; filename="data.bin"',
        'Content-Transfer-Encoding: base64',
        '',
        'AAECAwQFBgcICQ==',
        '--b1--',
        '.',
      ].join('\r\n')
      const replies = await converse(server.port, [
        'EHLO client.test',
        'MAIL FROM:<a@gmail.com>',
        'RCPT TO:<user@test.com>',
        'DATA',
        message,
      ])
      assert.equal(replies.at(-1), '250 2.0.0 dumped\r\n', replies.join(''))
    } finally {
      await server.stop()
    }
    // geoip records nothing without a MaxMind database
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(root, 'results.json'), 'utf8')),
      plugins.filter((p) => p !== 'geoip'),
    )
  })

  it('an @latest install takes no release younger than an hour', async () => {
    const name = 'haraka-v4-fresh-release-probe'
    const release = async (version: string, ageMs: number): Promise<Release> => {
      const dir = path.join(work, 'fresh', version)
      writeTree(dir, { 'package.json': JSON.stringify({ name, version }) })
      const r = await npm(dir, 'pack', '--pack-destination', path.join(work, 'fresh'))
      assert.equal(r.code, 0, r.out)
      const tarball = path.join(work, 'fresh', `${name}-${version}.tgz`)
      return {
        packed: { tarball, manifest: { name, version }, files: [] },
        time: new Date(Date.now() - ageMs).toISOString(),
      }
    }
    releases.set(name, [await release('1.0.0', 2 * 3_600_000), await release('1.0.1', 60_000)])
    const app = path.join(work, 'fresh', 'app')
    writeTree(app, { 'package.json': '{}' })
    const installed = await install(app, `${name}@latest`)
    assert.equal(installed.code, 0, installed.out)
    assert.equal(readManifest(path.join(app, 'node_modules', name, 'package.json')).version, '1.0.0')
  })

  it('haraka-suite alone: the haraka-suite command runs the suite, and the nested haraka finds it too', async () => {
    assert.equal((await global('suite', suite)).code, 0)
    assert.deepEqual(fs.readdirSync(path.join(work, 'suite', 'bin')), ['haraka-suite'])
    const cwd = fs.mkdtempSync(path.join(work, 'run-'))
    await suiteWorks('haraka-suite', (...args) => bin('suite', 'haraka-suite', cwd, ...args))
    assert.match(
      (await bin('suite', 'haraka-suite', cwd, '-c', 'nowhere')).out,
      / or haraka quickstart <domain> writes one\)/,
    )
    const root = path.join(cwd, 'q')
    const server = await serve(path.join(work, 'suite', 'bin', 'haraka-suite'), root, /http listening on [^\s:]+:(\d+)/)
    try {
      const ca = fs.readFileSync(path.join(root, 'config', 'tls_cert.pem'), 'utf8')
      for (const app of ['/webmail/', '/admin/']) {
        const page = await get(server.port, app, ca)
        assert.equal(page.status, 200, `${app}: ${page.body}`)
        assert.match(page.body, /^<!doctype html>/i, app)
      }
    } finally {
      await server.stop()
    }
    // without -c the current directory is the install, as in v3
    assert.match((await bin('suite', 'haraka-suite', path.join(cwd, 'q'), 'config', 'check')).out, /^config OK/)
    // npm links no bin of a dependency in a global install; haraka's own bin still finds the suite from inside it
    const nested = path.join(work, 'suite', 'lib', 'node_modules', 'haraka-suite', 'node_modules', 'haraka')
    assert.match((await sh(cwd, path.join(nested, 'dist', 'bin.js'), '--help')).out, /haraka quickstart/)
  })

  it('pg comes only with @haraka/postgres, which haraka finds beside it and which uses that haraka', async () => {
    const lib = (prefix: string) => path.join(work, prefix, 'lib', 'node_modules')
    const pg = (prefix: string) => fs.globSync('**/node_modules/pg/package.json', { cwd: lib(prefix) })
    assert.deepEqual(pg('mta'), [])
    assert.deepEqual(pg('suite'), [])
    const driver = packed.get('@haraka/postgres')?.tarball as string
    assert.equal((await global('pg', haraka, driver)).code, 0)
    assert.notDeepEqual(pg('pg'), [])
    const resolves = [
      "import { createRequire } from 'node:module'",
      `const haraka = createRequire(${JSON.stringify(path.join(lib('pg'), 'haraka', 'dist', 'index.js'))})`,
      "const driver = createRequire(haraka.resolve('@haraka/postgres'))",
      "console.log(driver.resolve('haraka/core') === haraka.resolve('haraka/core'))",
    ].join('\n')
    assert.equal((await sh(work, process.execPath, '--input-type=module', '-e', resolves)).out, 'true\n')
  })

  it('haraka and haraka-suite side by side, in either order: haraka runs the suite', async () => {
    for (const [prefix, order] of [
      ['both', [haraka, suite]],
      ['both-reversed', [suite, haraka]],
    ] as const) {
      for (const tarball of order) assert.equal((await global(prefix, tarball)).code, 0)
      assert.deepEqual(fs.readdirSync(path.join(work, prefix, 'bin')).sort(), ['haraka', 'haraka-suite'])
    }
    const cwd = fs.mkdtempSync(path.join(work, 'run-'))
    await suiteWorks('haraka', (...args) => bin('both', 'haraka', cwd, ...args))
    assert.equal((await npm(work, 'rm', '-g', '--prefix', path.join(work, 'both'), 'haraka-suite')).code, 0)
    assert.equal((await bin('both', 'haraka', cwd, 'auth')).code, 2)
  })

  it('haraka-suite in a project: npx haraka and npx haraka-suite run the suite', async () => {
    const project = path.join(work, 'project')
    fs.mkdirSync(project)
    fs.writeFileSync(path.join(project, 'package.json'), '{"name":"project","private":true}\n')
    assert.equal((await install(project, suite)).code, 0)
    await suiteWorks('haraka', (...args) => sh(project, 'npx', '--no-install', 'haraka', ...args))
    assert.match((await sh(project, 'npx', '--no-install', 'haraka-suite', '--help')).out, /^ {2}haraka-suite -c /m)
  })

  it('a library haraka or haraka-suite depends on installs neither, and loads without them', async () => {
    const project = path.join(work, 'libraries')
    fs.mkdirSync(project)
    fs.writeFileSync(path.join(project, 'package.json'), '{"name":"libraries","private":true,"type":"module"}\n')
    const libraries = ['@haraka/smtp', '@haraka/message-index', '@haraka/sieve']
    assert.equal((await install(project, ...libraries.map((n) => packed.get(n)?.tarball as string))).code, 0)
    for (const server of ['haraka', 'haraka-suite'])
      assert.equal(fs.existsSync(path.join(project, 'node_modules', server)), false, server)
    const load = libraries.map((n) => `await import('${n}')`).join('\n')
    assert.equal((await sh(project, process.execPath, '--input-type=module', '-e', load)).code, 0)
  })

  it("v3-test-fixtures under its v3 name: a v3 plugin's suite runs on it", async () => {
    const plugin = path.join(work, 'v3-plugin')
    writeTree(plugin, {
      'package.json': '{"name":"haraka-plugin-x","private":true}\n',
      'index.js': "exports.hook_rcpt = function (next) { next(DENY, 'no') }\n",
    })
    const fixtures = packed.get('@haraka/v3-test-fixtures')?.manifest
    assert.ok(fixtures, '@haraka/v3-test-fixtures is published')
    const alias = `haraka-test-fixtures@npm:@haraka/v3-test-fixtures@${fixtures.version}`
    assert.equal((await install(plugin, '-D', alias)).code, 0)
    // the kit's haraka is a peer: npm installs it beside the plugin
    assert.ok(fs.existsSync(path.join(plugin, 'node_modules', 'haraka', 'package.json')))
    const suite = [
      "const fixtures = require('haraka-test-fixtures')",
      "const plugin = new fixtures.plugin('x')",
      'plugin.hook_rcpt((code, msg) => console.log(code === DENY, msg))',
    ].join('\n')
    const r = await sh(plugin, process.execPath, '-e', suite)
    assert.match(r.out, /^true no$/m)
  })
})
