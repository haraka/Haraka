import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { closedPort } from '@haraka/testing'
import { createServer } from 'haraka'
import { createRedisClient } from '#redis'
import { lazyValkey } from '../../../../../conformance/lib/valkey.ts'
import { tmpDir, writeTree } from '../../../../../test/support/tmp.ts'

/** Verifies the 'Redis' section of docs/guide/plugins/writing.md: the example plugin runs against a real server. */

const example = path.join(import.meta.dirname, 'redis')
const page = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'docs', 'guide', 'plugins', 'writing.md')
const text = (chunk: Uint8Array) => Buffer.from(chunk).toString()

const container = lazyValkey('haraka-v4-rd1-valkey-docs')
after(() => container.stop())

/** The example install in a temp dir, with redis.ini pointing at `port`; the page shows the file as an operator writes it. */
async function start(port: number, password: string) {
  const root = tmpDir('docs-redis')
  fs.cpSync(example, root, { recursive: true })
  const ini = path.join(root, 'config', 'redis.ini')
  fs.writeFileSync(
    ini,
    fs
      .readFileSync(ini, 'utf8')
      .replace('port = 6379', `port = ${port}`)
      .replace('password = secret', `password = ${password}`),
  )
  writeTree(root, {
    'config/me': 'mx.test\n',
    'config/services': 'smtp\n',
    'config/smtp.ini': '[main]\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
    'config/http.ini': '[main]\nenabled=false\n',
    'config/log.ini': '[main]\nlevel=emerg\n',
  })
  const server = await createServer({ config: { dir: path.join(root, 'config'), watch: false } })
  const banner = async (ip: string) => {
    const conn = server.inject('mx', { ip, port: 40000 })
    const line = text(await conn.read()).trim()
    await conn.end()
    return line.slice(0, 3)
  }
  const close = async () => {
    await server.close()
    delete process.env.HARAKA
    delete process.env.HARAKA_TEST_ROOT
    fs.rmSync(root, { recursive: true, force: true })
  }
  return { banner, close }
}

describe('the connection counter of the Redis section', () => {
  let counter: Awaited<ReturnType<typeof start>>
  const raw = () => container.get().then((v) => createRedisClient({ port: v.port, password: v.password, db: 2 }))

  before(async () => {
    const valkey = await container.get()
    counter = await start(valkey.port, valkey.password)
  })
  after(() => counter.close())

  it('greets the first connections of an address and refuses the ones past max with 421', async () => {
    const { banner } = counter
    assert.deepEqual(
      [
        await banner('203.0.113.7'),
        await banner('203.0.113.7'),
        await banner('203.0.113.7'),
        await banner('203.0.113.7'),
      ],
      ['220', '220', '220', '421'],
    )
    assert.equal(await banner('203.0.113.8'), '220', 'another address has its own count')
  })
  it('keeps each count in the configured database, expiring after window seconds', async () => {
    const check = await raw()
    try {
      assert.equal(await check.command(['GET', 'conn_count:203.0.113.7']), '4')
      const ttl = (await check.command(['TTL', 'conn_count:203.0.113.7'])) as number
      assert.ok(ttl > 50 && ttl <= 60, `ttl ${ttl}`)
    } finally {
      await check.close()
    }
  })

  it('the page shows the example files', () => {
    const section = /^## Redis\n([\s\S]*?)(?=^## )/m.exec(fs.readFileSync(page, 'utf8'))?.[1] ?? ''
    const files = new Set(
      ['config/redis.ini', 'config/conn_count.ini', 'plugins/conn_count.ts'].map((f) =>
        fs.readFileSync(path.join(example, f), 'utf8').trimEnd(),
      ),
    )
    const blocks = [...section.matchAll(/^```(\w+)\n([\s\S]*?)\n```$/gm)].map((m) => m[2] as string)
    assert.ok(blocks.length >= 3, 'the section has no code blocks')
    for (const code of blocks) assert.ok(files.has(code), `no example file holds:\n${code}`)
  })
})

describe('the connection counter without Redis', () => {
  it('answers 421 when Redis is unreachable: a connect hook that throws is a temporary failure', async () => {
    const down = await start(await closedPort(), 'unused')
    try {
      assert.equal(await down.banner('203.0.113.9'), '421')
    } finally {
      await down.close()
    }
  })
})
