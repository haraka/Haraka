import assert from 'node:assert/strict'
import { test } from 'node:test'
import { directoryServiceRef } from '#auth'
import type { AccountId } from 'haraka/core'
import { ServiceRegistry } from 'haraka/core'
import { createDeliverService } from '#deliver'
import { queueStoreRef } from 'haraka/queue'
import { storeServiceRef } from '#store'
import { languageOfRef, type LanguageOf } from '../../src/i18n-server.ts'
import { memoryDirectory } from '../deliver/support/directory.ts'
import { logger, makeItem, memoryStore } from '../deliver/support/harness.ts'
import { memoryQueue } from '../deliver/support/memory-queue.ts'
import { metadataScriptStore, sieveDeliverySeams, sieveScriptStoreRef } from '#sieve'

const body = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text))
      c.close()
    },
  })

test('the vacation Subject follows the language service', async () => {
  const services = new ServiceRegistry()
  const store = memoryStore()
  const queue = memoryQueue()
  const directory = memoryDirectory({
    principals: [{ name: 'alice', emails: ['alice@example.com'] }],
    domains: [{ name: 'example.com' }],
  })
  services.provide(storeServiceRef, store)
  services.provide(queueStoreRef, queue)
  services.provide(directoryServiceRef, directory)
  services.provide(languageOfRef, { forAccount: async () => 'fr-CA' } as unknown as LanguageOf)
  const scripts = metadataScriptStore(store)
  services.provide(sieveScriptStoreRef, scripts)
  const { log } = logger()
  const seams = sieveDeliverySeams({ services, me: 'mx.example.com', log })
  const deliver = createDeliverService({ directory, store, log, sieve: seams.sieve, forward: seams.forward })
  const s = await scripts.put('alice' as AccountId, 'r', 'require "vacation"; vacation "away";')
  await scripts.activate('alice' as AccountId, s.id)
  const from = 'bob@remote.example'
  await deliver.deliver(
    makeItem(['alice@example.com'], { from }),
    body(`From: ${from}\r\nTo: alice@example.com\r\n\r\nx\r\n`),
  )
  const [item] = (await queue.list({}, { limit: 5 })).items
  const chunks: Uint8Array[] = []
  for await (const c of await queue.body(item?.id as never)) chunks.push(c)
  const mail = Buffer.concat(chunks).toString()
  assert.match(mail, /^Content-Language: fr-CA\r$/m)
  assert.match(mail, /^Subject: =\?UTF-8\?/m)
})
