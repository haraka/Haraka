import type { AccountId } from 'haraka/core'
import { createDeliverService } from 'haraka-suite/deliver'
import { messageIndexer } from '@haraka/message-index'
import { createSieveRunner, metadataScriptStore } from '#suite/sieve/index'
import {
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
} from 'haraka-suite/store'
import { memoryDirectory } from '../../packages/kernel/suite/test/deliver/support/directory.ts'
import { logger, makeItem } from '../../packages/kernel/suite/test/deliver/support/harness.ts'
import { bench, group, report } from './harness.ts'

// A delivery through a Sieve script below and above deliver.ini max_in_memory (1 MiB); the store keeps
// one blob per distinct message, so repeated deliveries do not grow it
const store = createStoreService({
  driver: createMemoryDriver(),
  blobs: createMemoryBlobStore(),
  notifier: createInProcessNotifier(),
  indexer: messageIndexer,
})
const scripts = metadataScriptStore(store)
const script = await scripts.put(
  'alice' as AccountId,
  'main',
  `require ["fileinto", "mailbox", "body", "editheader", "imap4flags"];
if header :contains "subject" "invoice" { fileinto :create "Invoices"; }
if address :domain :is "from" "spam.example" { discard; stop; }
if body :text :contains "unsubscribe" { addflag "\\\\Seen"; }
addheader "X-Sieve" "yes";`,
)
await scripts.activate('alice' as AccountId, script.id)
const sieve = createSieveRunner({ scripts, store, me: 'mx.example.com' })
const service = createDeliverService({
  directory: memoryDirectory({
    principals: [{ name: 'alice', emails: ['alice@example.com'] }],
    domains: [{ name: 'example.com' }],
  }),
  store,
  log: logger().log,
  sieve,
})

const message = (size: number) => {
  const head = 'From: sender@remote.example\r\nTo: alice@example.com\r\nSubject: newsletter\r\n\r\n'
  const line = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor.\r\n'
  return Buffer.from(`${head}${line.repeat(Math.ceil((size - head.length) / line.length))}to unsubscribe, reply\r\n`)
}

group('deliver through a Sieve script', () => {
  for (const [name, size] of [
    ['4 KB', 4096],
    ['256 KB', 256 * 1024],
    ['900 KB', 900 * 1024],
    ['3 MB', 3 * 1024 * 1024],
  ] as const) {
    const bytes = message(size)
    bench(name, async () => {
      const out = await service.deliver(
        { ...makeItem(['alice@example.com']), size: bytes.length },
        { open: async () => new Blob([bytes]).stream() },
      )
      if (out.get('alice@example.com')?.outcome !== 'stored') throw new Error('not stored')
    })
  }
})

if (import.meta.main) {
  await report()
  await sieve.close()
  await store.close()
}
