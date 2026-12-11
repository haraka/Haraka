import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef } from 'haraka-suite/auth'
import type { AccountId, Uid } from '#core'
import { metadataScriptStore } from '../../suite/src/sieve/index.ts'
import { StoreError, type StoreService, storeServiceRef, uidRange } from 'haraka-suite/store'
import { waitFor } from '@haraka/testing'
import { memoryDirectory } from '../../suite/test/deliver/support/directory.ts'
import { Client, type Started, start } from './support.ts'

const MIB = 1 << 20
/** `n` bytes of a message: a header block, then numbered lines. */
function message(n: number, subject: string): Buffer {
  const head = Buffer.from(`From: sender@good.test\r\nTo: alice@example.com\r\nSubject: ${subject}\r\n\r\n`)
  const line = (i: number) => `${String(i).padStart(9, '0')}:${'x'.repeat(66)}\r\n`
  const parts: string[] = []
  for (let i = 0; head.length + i * 79 < n; i++) parts.push(line(i))
  return Buffer.concat([head, Buffer.from(parts.join(''))])
}

async function inbox(s: Started, account: string, mailbox: string): Promise<Buffer[]> {
  const store = s.server.services.get(storeServiceRef) as StoreService
  let acc: Awaited<ReturnType<StoreService['open']>>
  try {
    acc = await store.open(account as AccountId)
  } catch (err) {
    if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return []
    throw err
  }
  try {
    const box = (await acc.mailboxes()).find((m) => m.name === mailbox)
    if (!box) return []
    const out: Buffer[] = []
    for await (const page of acc.fetchMeta(
      box.id,
      uidRange(1 as Uid, 0xffffffff as Uid),
      ['blob', 'size', 'index'],
      {},
    ))
      for (const m of page) {
        const raw = await acc.openPart({ blob: m.blob as never, start: 0, end: m.size as number })
        out.push(Buffer.from(await new Response(raw).arrayBuffer()))
      }
    return out
  } finally {
    await acc.close()
  }
}

/** Every store RPC method name published while `fn` runs. */
async function rpcMethods(fn: () => Promise<void>): Promise<string[]> {
  const methods: string[] = []
  const note = (m: unknown) => void methods.push((m as { method: string }).method)
  diagnostics_channel.subscribe('haraka:store:rpc', note)
  try {
    await fn()
    // the delivery's last RPCs are published after the SMTP reply; let the loop turn
    await new Promise((r) => setImmediate(r))
  } finally {
    diagnostics_channel.unsubscribe('haraka:store:rpc', note)
  }
  return methods
}

const directory = memoryDirectory({
  principals: [{ name: 'alice', emails: ['alice@example.com'] }],
  domains: [{ name: 'example.com' }],
})

describe('local delivery streams messages over deliver.ini max_in_memory (store-sqlite + blob-pack)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-deliver-stream-'))
  after(() => fs.rmSync(dir, { recursive: true, force: true }))
  let s: Started
  before(async () => {
    s = await start(
      {
        services: ['store', 'smtp', 'deliver'],
        store: {
          main: { driver: 'sqlite', blob: 'pack', search: 'none' },
          sqlite: { dir: path.join(dir, 'accounts') },
          pack: { dir: path.join(dir, 'pack') },
          processes: { count: 1 },
        },
        deliver: { main: { direct_local: true, max_in_memory: '1MB' } },
      },
      { services: [{ ref: directoryServiceRef, impl: directory }] },
    )
  })
  after(() => s.stop())

  async function send(bytes: Buffer): Promise<string[]> {
    const c = await Client.connect(s.port)
    try {
      await c.read()
      await c.send('EHLO client.test')
      const out = [await c.send('MAIL FROM:<sender@good.test>')]
      out.push(await c.send('RCPT TO:<alice@example.com>'))
      assert.match(out[1] ?? '', /^250/)
      out.push(await c.send('DATA'))
      c.write(Buffer.concat([bytes, Buffer.from('.\r\n')]))
      out.push(await c.read())
      return out
    } finally {
      c.close()
    }
  }

  it('a message over the limit is stored byte for byte through the streaming blob writer, not one RPC frame', async () => {
    const big = message(4 * MIB, 'large')
    const methods = await rpcMethods(() => send(big).then(() => undefined))
    assert.ok(methods.includes('blob.begin'), `blob.begin among ${[...new Set(methods)].join(',')}`)
    assert.ok(methods.includes('blob.commit'))
    assert.equal(methods.includes('appendRaw'), false, 'no appendRaw frame for a large message')
    // the session prepends its Received field; the rest is the message as sent
    const stored = await waitFor(async () => (await inbox(s, 'alice', 'INBOX'))[0], 'the message in INBOX')
    assert.match(stored.subarray(0, 200).toString(), /^Received: /)
    assert.equal(stored.subarray(stored.length - big.length).equals(big), true)
  })

  it('a message within the limit still goes through appendRaw in one frame', async () => {
    const small = message(1000, 'small')
    const methods = await rpcMethods(() => send(small).then(() => undefined))
    assert.ok(methods.includes('appendRaw'), `appendRaw among ${[...new Set(methods)].join(',')}`)
    assert.equal(methods.includes('blob.begin'), false)
    const stored = await inbox(s, 'alice', 'INBOX')
    assert.equal(stored.length, 2)
    assert.equal(stored[1]?.subarray((stored[1]?.length ?? 0) - small.length).equals(small), true)
  })

  it('a Sieve script files a streamed message by its header, and the stored bytes are unchanged', async () => {
    const scripts = metadataScriptStore(s.server.services.get(storeServiceRef))
    await scripts.put(
      'alice' as AccountId,
      'main',
      'require ["fileinto", "mailbox"];\r\nif header :contains "subject" "large" { fileinto :create "Big"; stop; }\r\n',
    )
    const [script] = await scripts.list('alice' as AccountId)
    await scripts.activate('alice' as AccountId, (script as { id: string }).id)
    const big = message(2 * MIB, 'large too')
    const out = await send(big)
    assert.match(out.at(-1) ?? '', /^250 /)
    const stored = await waitFor(async () => (await inbox(s, 'alice', 'Big'))[0], 'the message in Big')
    assert.equal(stored.subarray(stored.length - big.length).equals(big), true)
  })
})

describe('LMTP-in through the server (deliver.ini [listener:lmtp])', () => {
  let lmtp: Started
  before(async () => {
    lmtp = await start(
      {
        services: ['store', 'smtp', 'deliver'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        deliver: { main: { max_in_memory: '4KB' }, 'listener:lmtp': { host: '127.0.0.1', port: 0 } },
      },
      { services: [{ ref: directoryServiceRef, impl: directory }] },
    )
  })
  after(() => lmtp.stop())

  async function lmtpSend(port: number, rcpts: readonly string[], bytes: Buffer): Promise<string[]> {
    const c = await Client.connect(port)
    try {
      await c.read()
      await c.send('LHLO client.test')
      await c.send('MAIL FROM:<sender@good.test>')
      for (const r of rcpts) await c.send(`RCPT TO:<${r}>`)
      await c.send('DATA')
      c.write(Buffer.concat([bytes, Buffer.from('.\r\n')]))
      const reply = await c.read()
      return reply.split('\n').map((l) => l.trim())
    } finally {
      c.close()
    }
  }

  it('spools a message past max_in_memory as it arrives and stores it byte for byte', async () => {
    const big = message(512 * 1024, 'over lmtp')
    const replies = await lmtpSend(lmtp.ports.lmtp ?? 0, ['alice@example.com'], big)
    assert.deepEqual(replies, ['250 2.0.0 <alice@example.com> delivered'])
    const stored = await waitFor(async () => (await inbox(lmtp, 'alice', 'INBOX'))[0], 'the message in INBOX')
    assert.equal(stored.equals(big), true, 'LMTP adds no trace header')
    assert.equal(stored.length, big.length)
  })
})
