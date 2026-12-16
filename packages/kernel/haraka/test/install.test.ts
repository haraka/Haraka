import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { main } from '../src/cli.ts'
import { createServer } from '../src/create-server.ts'
import { Client, recordSink } from './support.ts'

const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')

async function run(args: string[]): Promise<{ code: unknown; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await main(args, { out: (t) => void out.push(t), err: (t) => void err.push(t), fetch })
  return { code, out: out.join(''), err: err.join('') }
}

describe('haraka -i <dir> (v3 install)', () => {
  let base: string
  before(() => {
    fs.mkdirSync(work, { recursive: true })
    base = fs.mkdtempSync(path.join(work, 'install-'))
  })
  after(() => fs.rmSync(base, { recursive: true, force: true }))

  it('writes an install directory that passes config check and answers SMTP', async () => {
    const root = path.join(base, 'new', 'haraka')
    const r = await run(['-i', root])
    assert.equal(r.code, 0, r.err)
    for (const entry of [
      'README',
      'package.json',
      'plugins',
      'docs',
      ...['smtp.ini', 'plugins', 'log.ini', 'me', 'host_list'].map((f) => `config/${f}`),
    ])
      assert.ok(fs.existsSync(path.join(root, entry)), entry)
    assert.equal(fs.readFileSync(path.join(root, 'config', 'me'), 'utf8'), `${os.hostname()}\n`)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name, 'haraka_local')
    assert.match(r.out, new RegExp(`created ${path.join(root, 'config', 'smtp.ini')}`))
    const check = await run(['config', 'check', '-c', root])
    assert.equal(check.err, '')
    assert.match(check.out, /^config OK/)

    const smtp = path.join(root, 'config', 'smtp.ini')
    const ini = fs.readFileSync(smtp, 'utf8')
    assert.match(ini, /^port=25$/m)
    fs.writeFileSync(smtp, ini.replace(/^port=25$/m, 'host=127.0.0.1\nport=0'))
    const server = await createServer({
      config: { dir: path.join(root, 'config'), watch: false },
      log: { sinks: [recordSink()] },
    })
    try {
      const port = (await server.listen())[0]?.info.port ?? 0
      const c = await Client.connect(port)
      assert.match(await c.read(), /^220 /)
      assert.match(await c.send('EHLO client.test'), /^250[- ]/)
      assert.match(await c.send('MAIL FROM:<>'), /^250 /)
      // no relaying without a plugin granting it (test/upgrade/npm-install.upgrade.ts adds haraka-plugin-relay)
      assert.match(await c.send('RCPT TO:<rcpt@example.org>'), /^[45]\d\d /)
      c.close()
    } finally {
      await server.close()
    }
  })

  it('merges into an existing directory: it keeps every file there; -f replaces only README and package.json', async () => {
    const root = path.join(base, 'existing')
    fs.mkdirSync(path.join(root, 'config'), { recursive: true })
    fs.writeFileSync(path.join(root, 'config', 'smtp.ini'), '[main]\nnodes=2\n')
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"mine"}\n')
    const r = await run(['--install', root])
    assert.equal(r.code, 0)
    assert.equal(fs.readFileSync(path.join(root, 'config', 'smtp.ini'), 'utf8'), '[main]\nnodes=2\n')
    assert.equal(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), '{"name":"mine"}\n')
    assert.ok(fs.existsSync(path.join(root, 'config', 'plugins')))
    assert.match(r.err, new RegExp(`kept ${path.join(root, 'config', 'smtp.ini')}: it exists`))
    const forced = await run(['-i', root, '-f'])
    assert.equal(forced.code, 0)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name, 'haraka_local')
    assert.equal(fs.readFileSync(path.join(root, 'config', 'smtp.ini'), 'utf8'), '[main]\nnodes=2\n')
  })
})
