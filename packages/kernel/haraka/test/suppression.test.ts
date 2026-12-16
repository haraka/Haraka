import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { type SuppressionList, suppressionListRef } from '#core'
import { definePlugin } from 'haraka'
import { memoryQueue, noPtr, type Started, start } from './support.ts'

const relayAll = definePlugin({ name: 'relay_all', hooks: { connect: (ctx) => void ctx.session.setRelaying(true) } })

async function session(s: Started, lines: readonly string[]): Promise<string[]> {
  const c = s.server.inject('mx', { ip: '192.0.2.9', port: 1 })
  const out: string[] = [(await c.read()).toString()]
  for (const l of lines) {
    c.write(`${l}\r\n`)
    out.push((await c.read()).toString().trim())
  }
  await c.end()
  return out
}

const send = (s: Started, rcpts: readonly string[]) =>
  session(s, [
    'EHLO client.test',
    'MAIL FROM:<news@example.com>',
    ...rcpts.map((r) => `RCPT TO:<${r}>`),
    'DATA',
    'Subject: hi\r\n\r\nhello\r\n.',
  ])

describe('suppression at RCPT', () => {
  let dir: string
  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-suppress-rcpt-'))
  })
  after(() => fs.rm(dir, { recursive: true, force: true }))

  const boot = async (action: 'reject' | 'drop', relaying = true) => {
    const queue = memoryQueue()
    const s = await start(
      {
        services: ['smtp', 'suppression'],
        plugins: relaying ? ['no-ptr', 'relay_all'] : ['no-ptr'],
        suppression: { main: { action }, sqlite: { path: path.join(dir, `${action}-${relaying}.sqlite`) } },
      },
      { plugins: [noPtr, relayAll], queue },
    )
    const list = s.server.services.get(suppressionListRef) as SuppressionList
    await list.add({ tenant: null, target: 'gone@remote.test', reason: 'complaint', source: 'fbl' })
    await list.add({ tenant: null, target: 'blocked.test', reason: 'manual', source: 'admin' })
    await list.add({ tenant: null, target: 'user@example.com', reason: 'unsubscribe', source: 'unsubscribe' })
    return { s, queue }
  }

  it('refuses a suppressed address or domain on relayed mail, naming the suppression', async () => {
    const { s, queue } = await boot('reject')
    try {
      const out = await send(s, ['Gone@remote.test', 'any@blocked.test', 'ok@remote.test'])
      assert.match(out[3] as string, /^550 5\.7\.1 <Gone@remote\.test> is on the suppression list \(complaint\)/)
      assert.match(out[4] as string, /^550 5\.7\.1 .*suppression list \(manual\)/)
      assert.match(out[5] as string, /^250 /)
      assert.match(out[7] as string, /^250 /)
      const rcpts = [...queue.items.values()].flatMap((x) => x.item.rcpts.map((r) => r.address.address))
      assert.deepEqual(rcpts, ['ok@remote.test'])
      assert.match(s.log.text(), /recipient <Gone@remote\.test> suppressed/)
    } finally {
      await s.stop()
    }
  })

  it('with action = drop accepts the recipient and queues nothing for it', async () => {
    const { s, queue } = await boot('drop')
    try {
      const out = await send(s, ['gone@remote.test', 'ok@remote.test'])
      assert.match(out[3] as string, /^250 /)
      assert.match(out[6] as string, /^250 /)
      const rcpts = [...queue.items.values()].flatMap((x) => x.item.rcpts.map((r) => r.address.address))
      assert.deepEqual(rcpts, ['ok@remote.test'])
      queue.items.clear()
      const only = await send(s, ['gone@remote.test'])
      assert.match(only[5] as string, /^250 /)
      assert.equal(queue.items.size, 0)
    } finally {
      await s.stop()
    }
  })

  it('leaves inbound mail alone', async () => {
    const { s, queue } = await boot('reject', false)
    try {
      const out = await send(s, ['user@example.com'])
      assert.match(out[3] as string, /^250 /)
      assert.equal(queue.items.size, 1)
    } finally {
      await s.stop()
    }
  })

  it('defers the recipient when the list cannot be read', async () => {
    const broken: SuppressionList = {
      action: 'reject',
      check: async () => {
        throw new Error('database is locked')
      },
      add: async () => assert.fail(),
      remove: async () => false,
      list: async () => ({ entries: [], next: null }),
      unsubscribeUrl: () => '',
      unsubscribeTarget: () => null,
    }
    const s = await start(
      { plugins: ['no-ptr', 'relay_all'] },
      { plugins: [noPtr, relayAll], queue: memoryQueue(), services: [{ ref: suppressionListRef, impl: broken }] },
    )
    try {
      const out = await session(s, ['EHLO client.test', 'MAIL FROM:<news@example.com>', 'RCPT TO:<a@remote.test>'])
      assert.match(out[3] as string, /^451 4\.3\.0 Suppression list unavailable/)
    } finally {
      await s.stop()
    }
  })
})
