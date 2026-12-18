import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { createConfigLoader, schema } from '@haraka/config/schema'
import { type AnyPluginDefinition, createLogger } from '#core'
import { milterPlugin } from '#external'
import { arcCheck } from '#mailauth'
import { suite } from 'haraka-suite'
import { tmpDir, writeTree } from '../../../../test/support/tmp.ts'
import { checkConfig, main } from '../src/cli.ts'
import { describeUnknown, invalidValues, lineOf, matches, readFiles, unknownKeys } from '../src/config-check.ts'
import { createServer } from '../src/create-server.ts'
import { recordSink } from './support.ts'

const quiet = createLogger({ sinks: [], level: 'emerg' }, { scope: 'config' })

const io = () => {
  const out: string[] = []
  const err: string[] = []
  return { out, err, io: { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t), fetch } }
}

/** An MTA install: smtp and outbound, a v3 plugin with its own ini, and a pop3.ini no service reads. */
function install(files: Record<string, string> = {}): string {
  const root = tmpDir('config-check')
  writeTree(root, {
    'config/services': 'smtp\noutbound\n',
    'config/smtp.ini': '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
    'config/http.ini': '[main]\nenabled=false\n',
    'config/plugins': 'legacy_one\n',
    'plugins/legacy_one.js': 'exports.hook_rcpt = (next) => next()\n',
    'config/legacy_one.ini': 'anything=1\n[whatever]\nkey=value\n',
    'config/pop3.ini': '[mian]\nx=1\n',
    ...files,
  })
  return path.join(root, 'config')
}

describe('scoped config/plugins sections', () => {
  it('refuses a section the plugins hooks never see, at start and in config check', async () => {
    const cases = [
      ['[sender:example.org]\nspf\n', 'config/plugins line 1: [sender:example.org] sections are not supported yet'],
      ['[tenant:t1]\nspf\n', 'config/plugins [tenant:t1] spf: [tenant:] sections do not apply to its hooks mail yet'],
      [
        '[domain:example.net]\nlegacy_one\n',
        'config/plugins [domain:example.net] legacy_one: [domain:] sections do not apply to v3 plugins yet',
      ],
    ] as const
    for (const [plugins, problem] of cases) {
      const dir = install({ 'config/plugins': plugins })
      process.env.HARAKA = path.dirname(dir)
      try {
        await assert.rejects(createServer({ config: { dir }, log: { sinks: [] } }), { message: problem })
      } finally {
        delete process.env.HARAKA
      }
      assert.ok(
        (await checkConfig(dir)).problems.some((p) => p.endsWith(problem)),
        problem,
      )
    }
  })
})

describe('unknown config keys', () => {
  it('a typo in outbound.ini is a warning at start, once, and an error in config check', async () => {
    const dir = install({ 'config/outbound.ini': '[retry]\nmax_agee=3\n' })
    const log = recordSink()
    process.env.HARAKA = path.dirname(dir)
    try {
      const server = await createServer({ config: { dir }, log: { sinks: [log] } })
      await server.close()
    } finally {
      delete process.env.HARAKA
    }
    const warned = log.records.filter((r) => /unknown (key|section)/.test(r.msg))
    assert.deepEqual(
      warned.map((r) => [r.level, r.msg]),
      [['warn', 'outbound.ini line 2: [retry] max_agee: unknown key, ignored; did you mean max_age?']],
    )

    const a = io()
    assert.equal(await main(['config', 'check', '-c', dir], a.io), 1)
    // one stream, so a terminal or an ssh session shows the lines in this order: errors, then notes
    assert.equal(a.err.join(''), '')
    // the v3 plugin's ini has no schema, and no configured service reads pop3.ini
    assert.equal(
      a.out.join(''),
      'error: outbound.ini line 2: [retry] max_agee: unknown key; did you mean max_age?\n' +
        'note: keys not checked (no schema): legacy_one.ini\n' +
        'note: not checked (no configured service or plugin reads them): pop3.ini\n' +
        'listeners: mx 127.0.0.1:0\n',
    )
  })

  it('names the v3 plugin that reads a file a native plugin would check', async () => {
    const v3Package = (name: string) => ({
      [`node_modules/haraka-plugin-${name}/package.json`]: `{"name":"haraka-plugin-${name}","main":"index.js"}`,
      [`node_modules/haraka-plugin-${name}/index.js`]: 'exports.hook_data_post = (next) => next()\n',
    })
    const dir = install({
      'config/plugins': 'arc\nharaka-plugin-dkim\nlegacy_one\n',
      ...v3Package('arc'),
      ...v3Package('dkim'),
      'config/arc.ini': '[main]\ndomain=example.com\n',
      'config/dkim.ini': '[sign]\nenabled=true\n',
    })
    assert.deepEqual((await checkConfig(dir)).notes, [
      'keys not checked (no schema): legacy_one.ini',
      'keys not checked (read by v3 plugin arc): arc.ini',
      'keys not checked (read by v3 plugin haraka-plugin-dkim): dkim.ini',
      'not checked (no configured service or plugin reads them): pop3.ini',
    ])
  })

  it('notes that the built-in dkim with dkim.ini [sign] and dkim_sign both sign: only the first signs a domain', async () => {
    const both = install({
      'config/plugins': 'legacy_one\ndkim\ndkim_sign\n',
      'config/dkim.ini': '[sign]\nenabled=true\n',
    })
    assert.ok(
      (await checkConfig(both)).notes.includes(
        'plugins line 3: dkim_sign and dkim (dkim.ini [sign] enabled) both sign relayed mail: each domain gets the signature of the first in config/plugins; keep one',
      ),
    )
    const verifyOnly = install({ 'config/plugins': 'legacy_one\ndkim\ndkim_sign\n' })
    assert.ok(!(await checkConfig(verifyOnly)).notes.some((n) => n.includes('both sign')))
  })

  it("leaves a v3 plugin's ini alone, and names unknown sections", async () => {
    const dir = install({ 'config/outbound.ini': '[retyr]\nmax_age=3\n' })
    assert.deepEqual((await checkConfig(dir)).problems, [
      'outbound.ini line 1: [retyr]: unknown section; did you mean [retry]?',
    ])
    fs.writeFileSync(path.join(dir, 'outbound.ini'), '[main]\n')
    const a = io()
    assert.equal(await main(['config', 'check', '-c', dir], a.io), 0)
    assert.match(a.out.join(''), /^config OK .*\nnote: keys not checked \(no schema\): legacy_one\.ini\n/)
  })

  it("reads haraka-plugin-mailauth's YAML: v3 keys are notes, a typo an error, an unparsable file skipped", async () => {
    const dir = install({ 'config/mailauth.yaml': 'dns:\n  maxLookups: 10\nminBitLength: 2048\nminBitLenght: 1\n' })
    assert.deepEqual((await checkConfig(dir)).problems, ['mailauth.yaml: [main] minBitLenght: unknown key'])
    fs.writeFileSync(path.join(dir, 'mailauth.yaml'), 'dns: [\n')
    assert.deepEqual((await checkConfig(dir)).problems, [])
  })

  it('config check resolves each config/services line as boot does, and names the right one', async () => {
    // a package named for a suite service that holds no service factory
    const dir = install({
      'config/services': 'smtp\n@example/lists\n',
      'node_modules/@example/lists/package.json': '{"name":"@example/lists","type":"module","main":"index.js"}',
      'node_modules/@example/lists/index.js': 'export const lists = {}\n',
    })
    const problem = 'config/services names @example/lists, which exports no service factory; did you mean lists?'
    assert.deepEqual((await checkConfig(dir, [suite])).problems, [`services: ${problem}`])
    process.env.HARAKA = path.dirname(dir)
    try {
      await assert.rejects(createServer({ config: { dir }, extensions: [suite], log: { sinks: [] } }), {
        message: problem,
      })
    } finally {
      delete process.env.HARAKA
    }
    fs.writeFileSync(path.join(dir, 'services'), 'smtp\nlists\n')
    assert.deepEqual((await checkConfig(dir, [suite])).problems, [])
    assert.match((await checkConfig(dir)).problems.join('\n'), /names lists, a haraka-suite service/)
    // the names the services had while their packages were published
    fs.writeFileSync(path.join(dir, 'services'), 'smtp\n@haraka/webmail\n')
    assert.deepEqual((await checkConfig(dir, [suite])).problems, [
      'services: config/services names @haraka/webmail; did you mean webmail?',
    ])
  })

  it('config check finds a bad value in store.ini', async () => {
    const dir = install({
      'config/services': 'store\n',
      'config/store.ini': '[main]\ndriver=sqlite\n[processes]\ncount=many\n',
    })
    assert.deepEqual((await checkConfig(dir, [suite])).problems, [
      'store.ini line 4: [processes] count: expected an integer',
    ])
  })
})

describe('a v3 config', () => {
  it('passes config check with notes for the v3 settings v4 does not use, and boots with info lines only', async () => {
    const root = tmpDir('config-check-v3')
    fs.cpSync(path.join(import.meta.dirname, 'fixtures', 'v3-config'), root, { recursive: true })
    const tls = path.join(import.meta.dirname, '..', '..', '..', '..', 'test', 'fixtures', 'tls')
    fs.copyFileSync(path.join(tls, 'key.pem'), path.join(root, 'config', 'tls_key.pem'))
    fs.copyFileSync(path.join(tls, 'cert.pem'), path.join(root, 'config', 'tls_cert.pem'))
    const dir = path.join(root, 'config')

    const a = io()
    assert.equal(await main(['config', 'check', '-c', dir], a.io), 0)
    assert.equal(a.err.join(''), '')
    const out = a.out.join('')
    assert.match(
      out,
      /^note: smtp\.ini: \[main\] daemonize \(line 30\), \[main\] daemon_log_file \(line 31\), \[main\] daemon_pid_file \(line 32\): v3 setting, not used by v4: v4 runs in the foreground/m,
    )
    assert.match(
      out,
      /^note: tls\.ini: \[main\] minVersion \(line 16\): v3 setting, not used by v4: `\[main\] min_version`$/m,
    )
    assert.match(
      out,
      /^note: spf\.ini: .*v3 setting, not used by v4: read by haraka-plugin-spf, which runs as in v3 when installed/m,
    )
    assert.match(
      out,
      /^note: arc\.ini: \[main\] enabled \(line 5\), .*\[main\] add_authentication_results \(line 32\): v3 setting, not used by v4: read by haraka-plugin-arc, which runs as in v3 when installed/m,
    )
    assert.match(
      out,
      /^note: mailauth\.yaml: \[dns\] maxLookups: v3 setting, not used by v4: read by haraka-plugin-mailauth, which runs as in v3 when installed; without it, .*10 DNS lookups$/m,
    )
    assert.match(
      out,
      /^note: mailauth\.yaml: \[main\] minBitLength: v3 setting, not used by v4: .*`\[main\] min_bits`/m,
    )
    assert.doesNotMatch(out, /not checked.*mailauth/)

    const log = recordSink()
    process.env.HARAKA = root
    try {
      const server = await createServer({ config: { dir }, log: { sinks: [log] } })
      await server.close()
    } finally {
      delete process.env.HARAKA
    }
    assert.deepEqual(
      log.records.filter((r) => r.level === 'warn' && /unknown|v3 setting/.test(r.msg)),
      [],
    )
    const v3 = log.records.filter((r) => /v3 settings v4 does not use/.test(r.msg))
    assert.deepEqual(
      v3.map((r) => [r.level, r.msg.split(':')[0]]),
      [
        'smtp.ini',
        'connection.ini',
        'tls.ini',
        'http.ini',
        'outbound.ini',
        'spf.ini',
        'dkim.ini',
        'arc.ini',
        'mailauth.yaml',
        'rspamd.ini',
      ].map((f) => ['info', f]),
    )
    assert.ok(v3.some((r) => r.msg === 'smtp.ini: 5 v3 settings v4 does not use; haraka config check lists them'))

    // a key in a v3 section that v3 did not have either is still a typo
    fs.appendFileSync(path.join(dir, 'connection.ini'), '\n[haproxy]\nenabeld=true\n')
    const { problems } = await checkConfig(dir)
    assert.deepEqual(problems, ['connection.ini line 82: [haproxy] enabeld: unknown key'])
  })
  it("checks and boots with v3's haraka in the install's node_modules (Haraka as a dependency of the install)", async () => {
    const dir = install({
      'node_modules/haraka/package.json': '{"name":"haraka","version":"3.5.4","main":"haraka.js"}\n',
      'node_modules/haraka/haraka.js': '',
      'node_modules/haraka/outbound/index.js': 'exports.send_email = () => {}\n',
    })
    assert.deepEqual((await checkConfig(dir)).problems, [])
    process.env.HARAKA = path.dirname(dir)
    try {
      const server = await createServer({ config: { dir }, log: { sinks: [] } })
      await server.close()
    } finally {
      delete process.env.HARAKA
    }
  })
})

describe('config check output', () => {
  it('errors first, then notes, each sorted by file and line and marked with its kind', async () => {
    const dir = install({
      'config/plugins': 'legacy_one\n# the v3 STARTTLS plugin\ntls ; built in now\n',
      'config/smtp.ini': '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n[main]\nuser=haraka\n',
      'config/outbound.ini': '[retry]\nmax_agee=3\n\n[retyr]\nmax_age=3\n',
      'config/connection.ini': '[max]\nmime_parts=1\nrcpts=-1\n[haproxy]\nhosts=1.2.3.4\n',
    })
    const a = io()
    assert.equal(await main(['config', 'check', '-c', dir], a.io), 1)
    assert.deepEqual(a.out.join('').split('\n'), [
      'error: connection.ini line 3: [max] rcpts: must be at least 0',
      'error: outbound.ini line 2: [retry] max_agee: unknown key; did you mean max_age?',
      'error: outbound.ini line 4: [retyr]: unknown section; did you mean [retry]?',
      'error: smtp.ini line 6: [main] user: v4 does not drop privileges; remove it and run Haraka as that user (systemd User=, AmbientCapabilities=CAP_NET_BIND_SERVICE)',
      'note: connection.ini: [max] mime_parts (line 2): v3 setting, not used by v4: v4 does not count MIME parts',
      'note: connection.ini: [haproxy] hosts (line 5): v3 setting, not used by v4: smtp.ini `[listener:<name>] proxy` and `proxy_trusted`',
      'note: plugins line 3: tls: STARTTLS is built in (tls.ini, [listener:*] tls=); this config/plugins line is not needed',
      'note: keys not checked (no schema): legacy_one.ini',
      'note: not checked (no configured service or plugin reads them): pop3.ini',
      'listeners: mx 127.0.0.1:0',
      '',
    ])
  })

  it('opens the key files the server reads at start and checks the install and queue dirs are writable', {
    skip: process.getuid?.() === 0 && 'root reads and writes anywhere',
  }, async () => {
    const tls = path.join(import.meta.dirname, '..', '..', '..', '..', 'test', 'fixtures', 'tls')
    const dir = install({
      'config/tls_key.pem': fs.readFileSync(path.join(tls, 'key.pem'), 'utf8'),
      'config/tls_cert.pem': fs.readFileSync(path.join(tls, 'cert.pem'), 'utf8'),
      'config/dkim/example.com/s1.pem': 'native key\n',
      'config/dkim/example.com/private': 'v3 key\n',
      'config/dkim/example.com/selector': 's1\n',
      'config/dkim.private.key': 'v3 default key\n',
      'queue/.keep': '',
    })
    const root = path.dirname(dir)
    assert.deepEqual((await checkConfig(dir)).problems, [])
    const locked = [
      path.join(dir, 'tls_key.pem'),
      path.join(dir, 'dkim', 'example.com', 's1.pem'),
      path.join(dir, 'dkim', 'example.com', 'private'),
      path.join(dir, 'dkim.private.key'),
      path.join(dir, 'dkim', 'example.com', 'selector'),
    ]
    for (const f of locked) fs.chmodSync(f, 0o000)
    fs.chmodSync(path.join(root, 'queue'), 0o555)
    fs.chmodSync(root, 0o555)
    const user = os.userInfo().username
    const fix = `(Haraka runs as ${user}: make it the owner, e.g. sudo chown -R ${user}: ${root})`
    try {
      // sorted by path
      assert.deepEqual((await checkConfig(dir)).problems, [
        `cannot write ${root}: permission denied ${fix}`,
        `cannot read ${locked[3]}: permission denied ${fix}`,
        `cannot read ${locked[2]}: permission denied ${fix}`,
        `cannot read ${locked[1]}: permission denied ${fix}`,
        `cannot read ${locked[4]}: permission denied ${fix}`,
        `cannot read ${locked[0]}: permission denied ${fix}`,
        `cannot write ${path.join(root, 'queue')}: permission denied ${fix}`,
      ])
    } finally {
      fs.chmodSync(root, 0o755)
      fs.chmodSync(path.join(root, 'queue'), 0o755)
      for (const f of locked) fs.chmodSync(f, 0o644)
    }
  })
})

describe('the schema registry behind config check', () => {
  it('reads files and checks values through mounted, pattern and plugin schemas', async () => {
    const dir = tmpDir('config-check-values')
    writeTree(dir, {
      'external.ini': '[milter.one]\nsocket=inet:1\ntimeout_ms=0\n[mtahooks.x]\ngrant[]=/a\n',
      'imap.ini': '[listener:imap]\nport=x\n',
      'own.ini': 'size=big\n[policy]\nrule=deny\n[extra]\nx=1\n',
      'custom.ini': 'whatever=1\n',
      'own.json': '{"size": 1}',
      'arc.ini': '[seal]\ndomain=example.com\n=x\n',
    })
    const plugin = (file: string, fileSchema: unknown) =>
      ({ name: file, config: { file, schema: fileSchema } }) as AnyPluginDefinition
    const own = schema({ main: { size: 'int=1' } })
    const custom = { '~standard': { version: 1, vendor: 'x', validate: (value: unknown) => ({ value }) } }
    const read = await readFiles(
      {
        services: ['imap'],
        plugins: [
          milterPlugin,
          arcCheck,
          plugin('own.ini', own),
          plugin('own.json', own),
          plugin('custom.ini', custom),
        ] as AnyPluginDefinition[],
      },
      null,
    )
    assert.equal(read.get('custom.ini')?.keys, null)
    assert.equal(read.get('own.json')?.keys, null)
    assert.deepEqual(
      unknownKeys(dir, read).map((u) => describeUnknown(u)),
      ['own.ini line 4: [extra]: unknown section'],
    )
    const loader = createConfigLoader({ kind: 'directory', dir, watch: false }, quiet)
    try {
      assert.deepEqual((await invalidValues(dir, loader, read)).sort(), [
        "arc.ini line 3: [seal]: Invalid line '=x'",
        'external.ini line 3: [milter.one] timeout_ms: must be at least 1',
        'imap.ini line 2: [listener:imap] port: expected an integer',
        'own.ini line 1: [main] size: expected an integer',
      ])
    } finally {
      await loader.close()
    }
  })

  it('matches name patterns and finds lines', () => {
    assert.equal(matches('listener:<name>', 'listener:mx'), true)
    assert.equal(matches('listener:<name>', 'listener:'), false)
    assert.equal(matches('milter.<name>.x', 'milter.a.y'), false)
    assert.equal(matches('main', 'main'), true)
    const text = 'a=1\n[s]\nk[]=1\nk[]=2\n[s]\nk=3\n'
    assert.equal(lineOf(text, 'main', 'a'), 1)
    assert.equal(lineOf(text, 's', 'k'), 6)
    assert.equal(lineOf(text, 's'), 5)
    assert.equal(lineOf(text, 'nope'), undefined)
    assert.equal(describeUnknown({ file: 'x.ini', section: 's', key: 'k' }), 'x.ini: [s] k: unknown key')
  })
})

describe('listeners in config check', () => {
  it('lists each listener the config opens; an empty imap.ini [listener] value is off', async () => {
    const dir = install({
      'config/services': 'smtp\nimap\nmanagesieve\ndeliver\n',
      'config/http.ini': '[main]\nport=8081\n',
      'config/imap.ini': '[listener]\nimap=\nimaps=[::]:993\n',
      'config/deliver.ini': '[listener:lmtp]\nhost=127.0.0.1\nport=24\n',
      'config/pop3.ini': '',
    })
    assert.deepEqual((await checkConfig(dir, [suite])).listeners, [
      'mx 127.0.0.1:0',
      'imap off',
      'imaps [::]:993',
      'managesieve 127.0.0.1:4190',
      'lmtp 127.0.0.1:24',
      'http 127.0.0.1:8081',
    ])
    const a = io()
    await main(['config', 'check', '-c', dir], a.io, [suite])
    assert.match(
      a.out.join(''),
      /\nlisteners: mx 127\.0\.0\.1:0, imap off, imaps \[::\]:993, managesieve 127\.0\.0\.1:4190, lmtp 127\.0\.0\.1:24, http 127\.0\.0\.1:8081\n$/,
    )
  })
})
