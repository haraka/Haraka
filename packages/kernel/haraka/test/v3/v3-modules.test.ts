import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, afterEach, before, describe, it } from 'node:test'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

import { Plugin } from '../../src/v3/plugin.ts'

const hasIconv = (() => {
  try {
    createRequire(import.meta.url)('iconv')
    return true
  } catch {
    return false
  }
})()

// Outside any node_modules tree: the plugin finds no haraka-* of its own, so it gets haraka/v3's.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-v3-modules-'))
const write = (rel: string, body: string) => {
  const p = path.join(tmp, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, body)
}

before(() => {
  write('config/smtp.ini', '[main]\npublic_ip=192.0.2.5\n')
  write('config/v3dir/a.ini', 'x=1\n')
  write(
    'plugins/v3mods.js',
    `exports.mods = {
  net_utils: require('haraka-net-utils'),
  utils: require('haraka-utils'),
  DSN: require('haraka-dsn'),
  tlds: require('haraka-tld'),
  constants: require('haraka-constants'),
  Notes: require('haraka-notes'),
  ResultStore: require('haraka-results'),
  message: require('haraka-email-message'),
  MessageStream: require('haraka-message-stream'),
  config: require('haraka-config'),
}
`,
  )
})

after(() => fs.rmSync(tmp, { recursive: true, force: true }))

afterEach(() => {
  delete process.env.HARAKA_TEST_ROOT
})

// biome-ignore lint/suspicious/noExplicitAny: v3 modules are untyped to a v3 plugin
const mods = (): Record<string, any> => {
  process.env.HARAKA_TEST_ROOT = tmp
  return new Plugin('v3mods').mods
}

describe('v3 modules a plain plugin requires by bare name', () => {
  it('are the 2.x line: haraka-net-utils fixes v3 plugins get', () => {
    const { net_utils } = mods()
    assert.equal(net_utils.ip_in_list(['10.0.0.0/8'], '::ffff:10.1.2.3'), true)
    assert.equal(net_utils.ip_in_list(['::/0'], '2001:db8::1'), true)
    assert.equal(net_utils.parse_proxy_line('PROXY TCP4 127.1 127.0.0.1 1 2'), null)
    assert.equal(typeof net_utils.HarakaMx, 'function')
  })

  it('net-utils keeps v3 callbacks and an assignable config', async () => {
    const { net_utils, config } = mods()
    const own = config.module_config(tmp)
    net_utils.config = own
    assert.equal(net_utils.config, own)
    const ip = await new Promise((resolve, reject) =>
      net_utils.get_public_ip((err: Error | null, v: string) => (err ? reject(err) : resolve(v))),
    )
    assert.equal(ip, '192.0.2.5')
    assert.equal(await net_utils.get_public_ip(), '192.0.2.5')
    const [errors, ips] = await new Promise<[unknown[], string[]]>((resolve) =>
      net_utils.get_ips_by_host(42, (errs: unknown[], found: string[]) => resolve([errs, found])),
    )
    assert.ok(errors.length > 0)
    assert.deepEqual(ips, [])
    assert.deepEqual(await net_utils.get_ips_by_host(42), [])
    const [mxErr, mxs] = await new Promise<[Error, unknown[]]>((resolve) =>
      net_utils.get_mx(Symbol('no domain'), (err: Error, found: unknown[]) => resolve([err, found])),
    )
    assert.ok(mxErr instanceof TypeError)
    assert.deepEqual(mxs, [])
    await assert.rejects(net_utils.get_mx(Symbol('no domain')), TypeError)
  })

  it('haraka-config getDir takes a v3 callback, or returns a promise', async () => {
    const { config } = mods()
    const own = config.module_config(tmp)
    const files = await new Promise<{ path: string }[]>((resolve, reject) =>
      own.getDir('v3dir', {}, (err: Error | null, f: { path: string }[]) => (err ? reject(err) : resolve(f))),
    )
    assert.deepEqual(
      files.map((f) => path.basename(f.path)),
      ['a.ini'],
    )
    assert.equal((await own.getDir('v3dir', {})).length, 1)
    const noOpts = await new Promise<unknown[]>((resolve) =>
      own.getDir('v3dir', (_: Error | null, f: unknown[]) => resolve(f)),
    )
    assert.equal(noOpts.length, 1)
    const escaped = await new Promise((resolve) => own.getDir('../..', {}, (err: Error | null) => resolve(err)))
    assert.ok(escaped instanceof Error)
  })

  it('haraka-message-stream add_line_end and get_data take v3 callbacks', async () => {
    const { MessageStream, message } = mods()
    assert.equal(message.stream, MessageStream)
    const ms = new MessageStream({ main: {} }, 'id-1')
    ms.add_line('Subject: x\r\n')
    ms.add_line('\r\n')
    ms.add_line('body\r\n')
    await new Promise<void>((resolve) => ms.add_line_end(resolve))
    const data = await new Promise<Buffer>((resolve) => ms.get_data(resolve))
    assert.equal(data.toString(), 'Subject: x\r\n\r\nbody\r\n')
    const opts = await new Promise<Buffer>((resolve) => ms.get_data({ line_endings: '\n' }, resolve))
    assert.equal(opts.toString(), 'Subject: x\n\nbody\n')
    assert.equal((await ms.get_data()).length, data.length)
    ms.destroy()
    const quiet = new MessageStream({ main: {} }, 'id-2')
    quiet.add_line('x\r\n')
    await quiet.add_line_end()
    quiet.destroy()
  })

  it('haraka-utils FsyncWriteStream.close takes a v3 callback', async () => {
    const { utils } = mods()
    const file = path.join(tmp, 'fsync.txt')
    const ws = new utils.FsyncWriteStream(file)
    ws.write('x')
    await new Promise<void>((resolve, reject) => ws.close((err?: Error) => (err ? reject(err) : resolve())))
    assert.equal(fs.readFileSync(file, 'utf8'), 'x')
    const again = new utils.FsyncWriteStream(file)
    await again.close()
    assert.equal(typeof utils.uuid(), 'string')
  })

  it('the others keep their v3 shape', async () => {
    const { DSN, tlds, constants, Notes, ResultStore, message } = mods()
    assert.equal(DSN.no_such_user().code, 550)
    await tlds.ready
    assert.equal(tlds.get_organizational_domain('a.b.example.co.uk'), 'example.co.uk')
    assert.equal(constants.translate(902), 'DENY')
    assert.equal(constants.connection.state.CMD, 1)
    const g: Record<string, number> = {}
    constants.import(g)
    assert.equal(g.DENYSOFT, 903)
    assert.equal(new Notes({ a: 1 }).get('a'), 1)
    assert.equal(typeof ResultStore, 'function')
    const header = new message.Header()
    header.parse(['Subject: hi\n'])
    assert.equal(header.get('subject'), 'hi\n')
  })

  // haraka-utils 3.0.2: U+009B is a terminal's CSI
  it('haraka-utils sanitize strips C1 controls too', () => {
    const { utils } = mods()
    assert.equal(utils.sanitize('a\u0080b\u009b[31mc\u009fd'), 'ab[31mcd')
  })
})

describe('@haraka/email-message at load', () => {
  // its own process: the module prints once, when it is first loaded
  const load = (level: string) => {
    const src = path.join(import.meta.dirname, '..', '..', 'src', 'v3')
    const script = `import { logger } from ${JSON.stringify(path.join(src, 'logger.ts'))}
import { v3Module } from ${JSON.stringify(path.join(src, 'v3-modules.ts'))}
logger.set_loglevel('${level}')
v3Module('haraka-email-message')`
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, NODE_V8_COVERAGE: '' },
    })
  }

  it('says it has no native iconv in the log at debug, never on stdout', {
    skip: hasIconv && 'iconv installed',
  }, () => {
    assert.equal(load('info').stdout, '')
    assert.match(load('debug').stdout, /^\[DEBUG\] \[boot\] \[email-message\] Using iconv-lite only\./)
  })
})
