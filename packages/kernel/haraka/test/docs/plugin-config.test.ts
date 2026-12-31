import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { createServer, definePlugin, type Server } from 'haraka'
import { tmpDir, writeTree } from '../../../../../test/support/tmp.ts'
import { checkConfig, main } from '../../src/cli.ts'
import { recordSink } from '../support.ts'
import { libraryConfig } from './plugin-config/library.ts'
import dnsblLite from './plugin-config/plugins/dnsbl_lite/index.ts'

/** Verifies the 'Config files' section of docs/guide/plugins/writing.md: the example plugin runs, and each rule holds. */

const example = path.join(import.meta.dirname, 'plugin-config')
const page = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'docs', 'guide', 'plugins', 'writing.md')
const text = (chunk: Uint8Array) => Buffer.from(chunk).toString()

/** A dir-mode server sets these to its root and keeps the first one for every later server of the process. */
const forgetRoot = () => {
  delete process.env.HARAKA
  delete process.env.HARAKA_TEST_ROOT
}

/** The recipients each DATA command found: where the alias rewrite and the recipient limit show. */
const seen: string[][] = []
const capture = definePlugin({
  name: 'capture',
  hooks: {
    data(ctx) {
      seen.push(ctx.txn.rcpts.map((r) => r.address.address))
    },
  },
})

const smtp = '[main]\nhost_list=example.com,example.org\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n'

/** The example install in a temp dir: its config, the plugin package, and the files every server needs. */
function install(files: Record<string, string> = {}): { root: string; config: string } {
  const root = tmpDir('plugin-config')
  fs.cpSync(example, root, { recursive: true })
  writeTree(root, {
    'config/me': 'mx.test\n',
    'config/services': 'smtp\n',
    'config/smtp.ini': smtp,
    'config/http.ini': '[main]\nenabled=false\n',
    'config/plugins': 'dnsbl_lite\ncapture\n',
    ...files,
  })
  return { root, config: path.join(root, 'config') }
}

async function startServer(
  config: string,
  extra: { watch?: boolean; plugins?: Parameters<typeof createServer>[0]['plugins'] } = {},
) {
  const log = recordSink()
  const server = await createServer({
    config: { dir: config, watch: extra.watch ?? false },
    plugins: extra.plugins ?? [capture],
    log: { sinks: [log], level: 'info' },
  })
  return { server, log }
}

/** Runs `body` against a server started on a fresh copy of the example install; `prepare` edits the config first. */
async function withServer(
  body: (s: { server: Server; config: string; log: ReturnType<typeof recordSink> }) => Promise<void>,
  prepare: (config: string) => void = () => undefined,
) {
  const { config } = install()
  prepare(config)
  const { server, log } = await startServer(config)
  try {
    await body({ server, config, log })
  } finally {
    await server.close()
    forgetRoot()
  }
}

/** One SMTP session from `ip`: the banner, the reply to each RCPT, and the recipients DATA found. */
async function talk(server: Server, ip: string, rcpts: readonly string[] = []) {
  const before = seen.length
  const conn = server.inject('mx', { ip, port: 40000 })
  const banner = text(await conn.read())
  const replies: string[] = []
  if (banner.startsWith('220')) {
    const lines = ['EHLO client.test', 'MAIL FROM:<x@sender.test>', ...rcpts.map((r) => `RCPT TO:<${r}>`), 'DATA']
    for (const line of lines) {
      conn.write(`${line}\r\n`)
      replies.push(text(await conn.read()).slice(0, 3))
    }
  }
  await conn.end()
  return { banner: banner.trim(), codes: replies.slice(2, -1), queued: seen.length > before ? seen.at(-1) : undefined }
}

/** What `haraka config check` printed, with the temp dir as /etc/haraka/config: the page's `text` blocks must match it. */
const shown: string[] = []

const listed = (text: string) => `554 ${text}`
const write = (config: string, file: string, content: string) => fs.writeFileSync(path.join(config, file), content)

describe('shipped defaults', () => {
  it('sit under the operator files: key by key for ini and json, the whole file for a list', async () => {
    await withServer(async ({ server }) => {
      // routes: the operator's key; main.text: the shipped default; the operator's zones file replaced the shipped list
      assert.equal((await talk(server, '203.0.113.9')).banner, listed('Listed by the operator'))
      assert.equal((await talk(server, '192.0.2.1')).banner, listed('Listed by the shipped defaults'))
      assert.match((await talk(server, '198.51.100.1')).banner, /^220 /)
    })
  })

  it('give their list and their routes when the operator has no zones file', async () => {
    await withServer(
      async ({ server }) => {
        assert.equal((await talk(server, '198.51.100.1')).banner, listed('Documentation range, shipped'))
        assert.match((await talk(server, '203.0.113.9')).banner, /^220 /)
      },
      (config) => fs.rmSync(path.join(config, 'dnsbl_lite.zones')),
    )
  })

  it('supply an alias the operator has not written, and the operator adds another beside it', async () => {
    await withServer(
      async ({ server }) => {
        const shipped = await talk(server, '203.0.114.1', ['postmaster@example.com'])
        assert.deepEqual([shipped.codes, shipped.queued], [['250'], ['ann@example.com']])
        const added = await talk(server, '203.0.114.1', ['sales@example.com'])
        assert.deepEqual(added.queued, ['bob@example.com'])
      },
      (config) => write(config, 'dnsbl_lite.aliases.json', '{"aliases":{"sales@example.com":"bob@example.com"}}'),
    )
  })
})

describe('wildcard sections', () => {
  it('limit recipients per domain; a domain without a section takes [main] max', async () => {
    await withServer(async ({ server }) => {
      // [example.com] max = 1; example.org takes [main] max = 2
      assert.deepEqual((await talk(server, '203.0.114.1', ['a@example.com', 'b@example.com'])).codes, ['250', '452'])
      assert.deepEqual((await talk(server, '203.0.114.1', ['a@example.org', 'b@example.org', 'c@example.org'])).codes, [
        '250',
        '250',
        '452',
      ])
    })
  })
})

describe('reload', () => {
  it('swaps the snapshot when any one of the files changes', async () => {
    await withServer(async ({ server, config }) => {
      write(config, 'dnsbl_lite.zones', '203.0.113.\n')
      await server.reload()
      assert.match((await talk(server, '192.0.2.1')).banner, /^220 /)

      write(config, 'dnsbl_lite.ini', '[main]\ntext = Blocked\n[routes]\n')
      await server.reload()
      assert.equal((await talk(server, '203.0.113.9')).banner, listed('Blocked'))

      write(config, 'dnsbl_lite.aliases.json', '{"aliases":{"sales@example.com":"bob@example.com"}}')
      await server.reload()
      assert.deepEqual((await talk(server, '203.0.114.1', ['sales@example.com'])).queued, ['bob@example.com'])
    })
  })

  it('keeps the last good snapshot of every file when one file is invalid, and says which and why', async () => {
    await withServer(async ({ server, config, log }) => {
      write(config, 'dnsbl_lite.zones', '')
      write(config, 'dnsbl_lite.aliases.json', '{"aliases":{"sales@example.com":"not an address"}}')
      await server.reload()
      assert.equal((await talk(server, '203.0.113.9')).banner, listed('Listed by the operator'))
      const problem = log.records.find((r) => r.level === 'error' && r.msg.includes('dnsbl_lite.aliases.json'))
      assert.match(problem?.msg ?? '', /aliases\.sales@example\.com.*keeping the old config/)
      assert.ok(log.records.some((r) => r.msg.includes('every config file of dnsbl_lite keeps its last good version')))

      write(config, 'dnsbl_lite.aliases.json', '{"aliases":{"sales@example.com":"bob@example.com"}}')
      await server.reload()
      assert.match((await talk(server, '203.0.113.9')).banner, /^220 /)
      assert.deepEqual((await talk(server, '203.0.114.1', ['sales@example.com'])).queued, ['bob@example.com'])
    })
  })

  it('keeps every file for an invalid ini too, and applies the good edits once the bad file is back as it was', async () => {
    await withServer(async ({ server, config }) => {
      const ini = fs.readFileSync(path.join(config, 'dnsbl_lite.ini'), 'utf8')
      write(config, 'dnsbl_lite.ini', '[main]\nmax = lots\n')
      write(config, 'dnsbl_lite.zones', '')
      await server.reload()
      assert.equal((await talk(server, '203.0.113.9')).banner, listed('Listed by the operator'))

      write(config, 'dnsbl_lite.ini', ini)
      await server.reload()
      assert.match((await talk(server, '203.0.113.9')).banner, /^220 /)
    })
  })

  it('runs onReload once per published snapshot, with the files', async () => {
    const { config } = install()
    const configs: unknown[] = []
    const watched: typeof dnsblLite = {
      ...dnsblLite,
      setup(env) {
        env.onReload((c) => void configs.push(c.files.zones))
      },
    }
    const { server } = await startServer(config, { plugins: [watched, capture] })
    try {
      write(config, 'dnsbl_lite.zones', '10.0.0.\n')
      await server.reload()
      write(config, 'dnsbl_lite.zones', '10.0.0.\n')
      await server.reload()
      assert.deepEqual(configs, [['10.0.0.']])
    } finally {
      await server.close()
      forgetRoot()
    }
  })

  it('follows the files on disk when the server watches them', async () => {
    const { config } = install()
    let reloaded: () => void = () => undefined
    const swapped = new Promise<void>((resolve) => {
      reloaded = resolve
    })
    const watched: typeof dnsblLite = {
      ...dnsblLite,
      setup(env) {
        env.onReload(() => reloaded())
      },
    }
    const { server } = await startServer(config, { watch: true, plugins: [watched, capture] })
    try {
      write(config, 'dnsbl_lite.zones', '')
      await swapped
      assert.match((await talk(server, '203.0.113.9')).banner, /^220 /)
    } finally {
      await server.close()
      forgetRoot()
    }
  })
})

describe('extra files by format', () => {
  const files: Record<string, string> = {
    'config/x.list': '# a comment\n  first  \n\nsecond\n',
    'config/x.value': '# a comment\n  only  \nignored\n',
    'config/x.data': '# kept\n  as written  \n\nlast\n',
    'config/x.json': '{"a":1}',
    'config/x.yaml': 'a: 1\n',
    'config/x.cfg.ini': '[main]\nn = 5\n',
    'config/plugins': 'x\n',
  }
  const spec = definePlugin({
    name: 'x',
    config: {
      file: 'x.ini',
      schema: { main: { name: 'string=n' } },
      files: {
        list: { file: 'x.list', format: 'list' },
        value: { file: 'x.value', format: 'value' },
        data: { file: 'x.data', format: 'data' },
        json: { file: 'x.json', format: 'json' },
        yaml: { file: 'x.yaml', format: 'yaml', schema: { a: 'int=0' } },
        ini: { file: 'x.cfg.ini', format: 'ini', schema: { main: { n: 'int=1' } } },
      },
    },
    setup(env) {
      const list: readonly string[] = env.config.files.list
      const value: string | null = env.config.files.value
      const data: readonly string[] = env.config.files.data
      const n: number = env.config.files.ini.main.n
      const a: number = env.config.files.yaml.a
      // @ts-expect-error a json file without a schema is unknown
      const bad = env.config.files.json.a
      // @ts-expect-error `files` holds the names the plugin declared
      const unknown = env.config.files.nothing
      void [list, value, data, n, a, bad, unknown]
      loaded.push(env.config.files)
    },
  })
  const loaded: unknown[] = []

  const run = async (config: Parameters<typeof createServer>[0]['config']) => {
    loaded.length = 0
    const server = await createServer({ config, plugins: [spec], log: { sinks: [] } })
    await server.close()
    return loaded[0]
  }

  it('reads each format as v3 did: list, value and data are lines; the rest are parsed', async () => {
    const { config } = install(files)
    const got = await run({ dir: config, watch: false }).finally(forgetRoot)
    assert.deepEqual(got, {
      list: ['first', 'second'],
      value: 'only',
      data: ['# kept', '  as written  ', '', 'last'],
      json: { a: 1 },
      yaml: { a: 1 },
      ini: { main: { n: 5 } },
    })
  })

  it('makes a missing file the empty value of its format', async () => {
    const { config } = install({ 'config/plugins': 'x\n' })
    const got = await run({ dir: config, watch: false }).finally(forgetRoot)
    assert.deepEqual(got, { list: [], value: null, data: [], json: {}, yaml: { a: 0 }, ini: { main: { n: 1 } } })
  })

  it('takes library mode objects named by the full file name', async () => {
    const got = await run({
      http: { main: { enabled: false } },
      plugins: ['x'],
      'x.list': ['a.example', 'b.example'],
      'x.value': 'one',
      'x.data': ['l1', ' l2'],
      'x.json': { a: 2 },
      'x.cfg.ini': { main: { n: '7' } },
    } as never)
    assert.deepEqual(got, {
      list: ['a.example', 'b.example'],
      value: 'one',
      data: ['l1', ' l2'],
      json: { a: 2 },
      yaml: { a: 0 },
      ini: { main: { n: 7 } },
    })
  })

  it('refuses library mode objects of the wrong shape, naming plugin and file', async () => {
    await assert.rejects(run({ http: { main: { enabled: false } }, plugins: ['x'], 'x.list': 'a.example' } as never), {
      message: 'plugin x: x.list: expected an array of strings',
    })
  })
})

describe('library mode', () => {
  it('serves the example plugin from objects; the shipped defaults are not read', async () => {
    const server = await createServer({ config: libraryConfig, plugins: [dnsblLite, capture] })
    try {
      assert.equal((await talk(server, '203.0.113.9')).banner, listed('Listed here'))
      assert.equal((await talk(server, '198.51.100.1')).banner, listed('Listed'))
      assert.deepEqual((await talk(server, '203.0.114.1', ['sales@example.com'])).queued, ['bob@example.com'])
      assert.deepEqual((await talk(server, '203.0.114.1', ['postmaster@example.com'])).queued, [
        'postmaster@example.com',
      ])
    } finally {
      await server.close()
    }
  })
})

describe('start', () => {
  it('fails on a present file that is invalid, naming plugin, file and key', async () => {
    await assert.rejects(
      (async () => {
        const { config } = install()
        write(config, 'dnsbl_lite.aliases.json', '{"aliases":{"sales":"x"}}')
        return startServer(config)
      })().finally(forgetRoot),
      { message: /^plugin dnsbl_lite: dnsbl_lite\.aliases\.json: aliases\.sales: /, code: 'CONFIG_INVALID' },
    )
  })

  it('fails on a required file that is missing, naming plugin and file', async () => {
    const needs = definePlugin({
      name: 'needs',
      config: {
        file: 'needs.ini',
        schema: { main: { a: 'int=1' } },
        files: { list: { file: 'needs.list', format: 'list', required: true } },
      },
    })
    const { config } = install({ 'config/plugins': 'needs\n' })
    await assert.rejects(startServer(config, { plugins: [needs] }).finally(forgetRoot), {
      message: 'plugin needs: needs.list: file not found',
      code: 'CONFIG_NOT_FOUND',
    })
  })

  it('refuses a main schema with a section named files', () => {
    assert.throws(
      () =>
        definePlugin({
          name: 'clash',
          config: { file: 'clash.ini', schema: { files: { a: 'int=1' } }, files: {} },
        }),
      /clash\.ini: `files` is reserved/,
    )
  })

  it('leaves a plugin without files as it was: the main snapshot, no files key', async () => {
    let config: unknown
    const plain = definePlugin({
      name: 'plain',
      config: { file: 'plain.ini', schema: { main: { a: 'int=4' } } },
      setup(env) {
        config = env.config
      },
    })
    const server = await createServer({
      config: { http: { main: { enabled: false } }, log: { main: { level: 'emerg' } }, plugins: ['plain'] },
      plugins: [plain],
    })
    await server.close()
    assert.deepEqual(config, { main: { a: 4 } })
  })
})

describe('config check', () => {
  const run = async (config: string) => {
    const out: string[] = []
    const code = await main(['config', 'check', '-c', config], {
      out: (t: string) => void out.push(t),
      err: () => undefined,
      fetch,
    })
    shown.push(out.join('').replaceAll(config, '/etc/haraka/config').trimEnd())
    return { code, out: out.join('') }
  }

  it('finds no problem and no warning in the example install', async () => {
    const { config } = install({ 'config/plugins': 'dnsbl_lite\n' })
    const report = await checkConfig(config)
    forgetRoot()
    assert.deepEqual([report.problems, report.warnings], [[], []])
  })

  it('warns about a key no schema entry claims, and fails only for a value that is invalid', async () => {
    const { config } = install({ 'config/plugins': 'dnsbl_lite\n' })
    write(config, 'dnsbl_lite.ini', '[main]\ntex = x\n[routes]\nany = entry\n[example.com]\nmax = 3\nmaxx = 4\n')
    const typo = await run(config)
    forgetRoot()
    assert.equal(typo.code, 0)
    assert.match(typo.out, /^config OK /)
    assert.match(
      typo.out,
      /warning: dnsbl_lite\.ini line 2: \[main\] tex: unknown key \(plugin dnsbl_lite\); did you mean text\?\n/,
    )
    assert.match(
      typo.out,
      /warning: dnsbl_lite\.ini line 7: \[example\.com\] maxx: unknown key \(plugin dnsbl_lite\); did you mean max\?\n/,
    )
    assert.doesNotMatch(typo.out, /any|routes/)
  })

  it('checks every extra file of the plugin, naming the plugin', async () => {
    const { config } = install({ 'config/plugins': 'dnsbl_lite\n' })
    write(config, 'dnsbl_lite.aliases.json', '{"aliases":{"sales":"x"}}')
    write(config, 'dnsbl_lite.ini', '[example.com]\nmax = lots\n')
    const report = await run(config)
    forgetRoot()
    assert.equal(report.code, 1)
    assert.match(report.out, /^error: dnsbl_lite\.aliases\.json \(plugin dnsbl_lite\): \[aliases\] sales: /m)
    assert.match(report.out, /^error: dnsbl_lite\.ini line 2: \[example\.com\] max: /m)
  })
})

describe('the Config files section of the writing page', () => {
  it('shows only code that exists: files of the example, and what config check printed', () => {
    const files = new Map<string, string>()
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(file)
        else files.set(fs.readFileSync(file, 'utf8').trimEnd(), path.relative(example, file))
      }
    }
    walk(example)
    const section =
      fs
        .readFileSync(page, 'utf8')
        .split(/^## Config files$/m)[1]
        ?.split(/^## /m)[0] ?? ''
    const blocks = [...section.matchAll(/^```(\w+)\n([\s\S]*?)\n```$/gm)].map((m) => ({
      lang: m[1] as string,
      code: m[2] as string,
    }))
    assert.ok(blocks.length > 0, 'no fenced block found')
    for (const { lang, code } of blocks) {
      if (['ts', 'ini', 'json', 'list'].includes(lang)) assert.ok(files.has(code), `no example file holds:\n${code}`)
      if (lang === 'text') assert.ok(shown.includes(code), `config check did not print:\n${code}`)
    }
  })
})
