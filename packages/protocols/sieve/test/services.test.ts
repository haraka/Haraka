import assert from 'node:assert/strict'
import { test } from 'node:test'
import { directoryServiceRef } from 'haraka-suite/auth'
import type { AccountId } from 'haraka/core'
import { clockServiceRef, type QueueId, ServiceRegistry } from 'haraka/core'
import { createDeliverService, type RecipientOutcome } from 'haraka-suite/deliver'
import { queueStoreRef } from 'haraka/queue'
import { storeServiceRef } from 'haraka-suite/store'
import { memoryDirectory } from '../../../kernel/suite/test/deliver/support/directory.ts'
import { logger, makeItem, memoryStore } from '../../../kernel/suite/test/deliver/support/harness.ts'
import { memoryQueue } from '../../../kernel/suite/test/deliver/support/memory-queue.ts'
import { metadataScriptStore, sieveDeliverySeams, sieveScriptStoreRef } from '../src/index.ts'
import { srsReverse } from 'haraka/queue'

const body = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text))
      c.close()
    },
  })

test('sieveDeliverySeams wires the runner and forward from services', async () => {
  const services = new ServiceRegistry()
  const store = memoryStore()
  const queue = memoryQueue()
  const directory = memoryDirectory({
    principals: [{ name: 'alice', emails: ['alice@example.com'] }],
    domains: [{ name: 'example.com' }, { name: 'relay.example', kind: 'relay' }],
  })
  services.provide(storeServiceRef, store)
  services.provide(queueStoreRef, queue)
  services.provide(directoryServiceRef, directory)
  const scripts = metadataScriptStore(store)
  services.provide(sieveScriptStoreRef, scripts)
  const { log } = logger()
  const seams = sieveDeliverySeams({ services, me: 'mx.example.com', log, srs: { secret: 's' } })
  const deliver = createDeliverService({ directory, store, log, sieve: seams.sieve, forward: seams.forward })
  const s = await scripts.put(
    'alice' as AccountId,
    'r',
    'require ["vacation", "copy"]; redirect :copy "x@other.example"; vacation "away";',
  )
  await scripts.activate('alice' as AccountId, s.id)
  const run = async (from: string) => {
    const text = `From: ${from}\r\nTo: alice@example.com\r\nSubject: hi\r\n\r\nx\r\n`
    const out = await deliver.deliver(makeItem(['alice@example.com'], { from }), body(text))
    return out.get('alice@example.com') as RecipientOutcome
  }
  assert.equal((await run('bob@remote.example')).outcome, 'stored')
  assert.equal((await run('carol@example.com')).outcome, 'stored')
  assert.equal((await run('dave@relay.example')).outcome, 'stored')
  const items = (await queue.list({}, { limit: 20 })).items
  const senders = items.map((i) => i.mailFrom.address).sort()
  assert.equal(senders.filter((a) => a === '').length, 3, 'three vacation responses with a null sender')
  assert.ok(senders.includes('carol@example.com'), 'a local sender is not rewritten')
  assert.equal(senders.filter((a) => a.startsWith('SRS0=')).length, 2, 'remote and relay senders are rewritten')
  assert.ok(senders.every((a) => !a.startsWith('SRS0=') || a.endsWith('@mx.example.com')))
  const toCarol = items.find((i) => i.rcpts[0]?.address.address === 'carol@example.com')
  assert.equal(toCarol?.destination.class, 'local', 'a reply to a local sender goes to the delivery step')
  assert.ok(
    items
      .filter((i) => i.rcpts[0]?.address.address === 'x@other.example')
      .every((i) => i.destination.class === 'remote'),
  )
})

test('sieveDeliverySeams hands the seal to the forward: an alias copy goes out sealed', async () => {
  const services = new ServiceRegistry()
  const store = memoryStore()
  const queue = memoryQueue()
  const directory = memoryDirectory({
    principals: [{ name: 'alice', emails: ['alice@example.com'] }],
    aliases: { 'team@example.com': ['alice@example.com', 'far@other.example'] },
    domains: [{ name: 'example.com' }],
  })
  services.provide(storeServiceRef, store)
  services.provide(queueStoreRef, queue)
  services.provide(directoryServiceRef, directory)
  services.provide(sieveScriptStoreRef, metadataScriptStore(store))
  const { log } = logger()
  const seams = sieveDeliverySeams({ services, me: 'mx.example.com', log, seal: async () => 'ARC-Seal: i=1\r\n' })
  const deliver = createDeliverService({ directory, store, log, sieve: seams.sieve, forward: seams.forward })
  const out = await deliver.deliver(
    makeItem(['team@example.com'], { from: 'bob@remote.example' }),
    body('From: bob@remote.example\r\nTo: team@example.com\r\nSubject: hi\r\n\r\nx\r\n'),
  )
  assert.equal(out.get('team@example.com')?.outcome, 'stored')
  const [item] = (await queue.list({ class: 'remote' }, { limit: 5 })).items
  assert.deepEqual(
    [item?.rcpts[0]?.address.address, await new Response(await queue.body(item?.id as QueueId)).text()],
    [
      'far@other.example',
      'ARC-Seal: i=1\r\nFrom: bob@remote.example\r\nTo: team@example.com\r\nSubject: hi\r\n\r\nx\r\n',
    ],
  )
})

test('sieveDeliverySeams reads the clock from clockServiceRef', async () => {
  const services = new ServiceRegistry()
  const store = memoryStore()
  const queue = memoryQueue()
  const directory = memoryDirectory({ principals: [{ name: 'alice', emails: ['alice@example.com'] }] })
  const at = Date.UTC(2031, 0, 2)
  services.provide(storeServiceRef, store)
  services.provide(queueStoreRef, queue)
  services.provide(clockServiceRef, { now: () => at, monotonic: () => 0 })
  const scripts = metadataScriptStore(store)
  services.provide(sieveScriptStoreRef, scripts)
  const { log } = logger()
  const seams = sieveDeliverySeams({ services, me: 'mx.example.com', log, srs: { secret: 's' } })
  const deliver = createDeliverService({ directory, store, log, sieve: seams.sieve, forward: seams.forward })
  const s = await scripts.put('alice' as AccountId, 'r', 'redirect "x@other.example";')
  await scripts.activate('alice' as AccountId, s.id)
  const text = 'From: bob@remote.example\r\nTo: alice@example.com\r\nSubject: hi\r\n\r\nx\r\n'
  await deliver.deliver(makeItem(['alice@example.com'], { from: 'bob@remote.example' }), body(text))
  const [item] = (await queue.list({}, { limit: 1 })).items
  const srs = { secret: 's', domain: 'mx.example.com' }
  // the SRS timestamp is the clock's day: valid on it, expired 30 days later
  assert.equal(srsReverse(item?.mailFrom.address ?? '', { ...srs, now: () => at }), 'bob@remote.example')
  assert.equal(srsReverse(item?.mailFrom.address ?? '', { ...srs, now: () => at + 30 * 86_400_000 }), null)
})

test('sieveDeliverySeams works without a directory or SRS', async () => {
  const services = new ServiceRegistry()
  services.provide(storeServiceRef, memoryStore())
  const { log } = logger()
  const seams = sieveDeliverySeams({ services, me: 'mx', log })
  assert.equal(await seams.sieve.script('nobody' as AccountId), null)
})
