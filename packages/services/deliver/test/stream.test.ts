import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { after, describe, it } from 'node:test'
import v8 from 'node:v8'
import vm from 'node:vm'
import { definePluginFor, type MailboxId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import type { QueueItem } from 'haraka/queue'
import { createTestKernel } from '@haraka/testing'
import {
  createInProcessNotifier,
  createMemoryDriver,
  createStoreService,
  type BlobStore,
  type StoreService,
  uidSet,
} from 'haraka-suite/store'
import {
  createDeliverService,
  type DeliverHooks,
  deliverHookTable,
  type ForwardRequest,
  type RecipientOutcome,
  type SieveAction,
  type SieveRunner,
} from '../src/index.ts'
import type { MessageSource } from 'haraka/queue'
import { memoryDirectory } from './support/directory.ts'
import { logger, makeItem, memoryStore, stored } from './support/harness.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-deliver-stream-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const MIB = 1 << 20
/** A message of about `n` bytes: a header block, then numbered lines (so every chunk differs). */
function message(n: number): Buffer {
  const head = Buffer.from('From: sender@example.net\r\nTo: alice@example.com\r\nSubject: large\r\n\r\n')
  const line = (i: number) => `${String(i).padStart(9, '0')}:${'x'.repeat(66)}\r\n`
  const parts: string[] = []
  for (let i = 0; head.length + i * 79 < n; i++) parts.push(line(i))
  return Buffer.concat([head, Buffer.from(parts.join(''))])
}

const directory = () =>
  memoryDirectory({
    principals: [{ name: 'alice', emails: ['alice@example.com'] }],
    domains: [{ name: 'example.com' }],
  })

/** A blob store that keeps nothing: hashes what it is given, so delivery's own memory is what is measured. */
function discardingBlobs(onCommit?: () => void): BlobStore {
  const ids = new Set<string>()
  return {
    name: 'discard',
    writer() {
      const hash = createHash('sha256')
      let size = 0
      return {
        async write(chunk) {
          hash.update(chunk)
          size += chunk.byteLength
        },
        async commit() {
          onCommit?.()
          const id = hash.digest('hex') as never
          ids.add(id)
          return { id, size, created: true }
        },
        async abort() {},
      }
    },
    get: async () => {
      throw new Error('not stored')
    },
    has: async (id) => ids.has(id),
    size: async () => null,
    delete: async () => undefined,
    async *list() {},
    sweep: async () => ({ removed: 0, bytes: 0 }),
    close: async () => {},
  }
}

const text = async (s: ReadableStream<Uint8Array>) => Buffer.from(await new Response(s).arrayBuffer()).toString()

async function metaOf(store: StoreService, account: string, mailbox: string) {
  const s = await store.open(account as never)
  try {
    const mb = (await s.mailboxes()).find((m) => m.name === mailbox) as { id: MailboxId }
    const out: Record<string, unknown>[] = []
    for await (const page of s.fetchMeta(mb.id, uidSet([1]), ['blob', 'size', 'index'], {}))
      for (const m of page) out.push({ blob: m.blob, size: m.size, subject: m.index?.envelope.subject })
    return out
  } finally {
    await s.close()
  }
}

function setup(extra: Partial<Parameters<typeof createDeliverService>[0]> = {}, store = memoryStore()) {
  const { log } = logger()
  const forwards: ForwardRequest[] = []
  const service = createDeliverService({
    directory: directory(),
    store,
    log,
    forward: async (req) => {
      forwards.push(req)
      return ['F1' as never]
    },
    ...extra,
  })
  return { service, store, forwards, log }
}

const itemOf = (size: number): QueueItem => ({ ...makeItem(['alice@example.com']), size })
const sourceOf = (bytes: Buffer): MessageSource => ({ open: async () => new Blob([bytes]).stream() })

describe('deliver: a message too large for memory', () => {
  const bytes = message(3 * MIB)

  it('stores the same bytes and index as a message held in memory, read from its source once', async () => {
    const memory = setup({ maxInMemory: 64 * MIB })
    const streamed = setup({ maxInMemory: MIB, spoolDir: tmp })
    let opens = 0
    const source: MessageSource = {
      open: async () => {
        opens++
        return new Blob([bytes]).stream()
      },
    }
    const a = await memory.service.deliver(itemOf(bytes.length), sourceOf(bytes))
    const b = await streamed.service.deliver(itemOf(bytes.length), source)
    assert.equal(a.get('alice@example.com')?.outcome, 'stored')
    assert.equal(b.get('alice@example.com')?.outcome, 'stored')
    assert.equal(await stored(streamed.store, 'alice', 'INBOX'), await stored(memory.store, 'alice', 'INBOX'))
    assert.deepEqual(await metaOf(streamed.store, 'alice', 'INBOX'), await metaOf(memory.store, 'alice', 'INBOX'))
    // nothing reads the index on the way (no script, no hook): one pass, and the store indexes the blob itself
    assert.equal(opens, 1)
  })

  it('copies a stream it cannot re-open to the encrypted spool, reads it back, and leaves no file', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'spool-'))
    const { service, store } = setup({ maxInMemory: MIB, spoolDir: dir })
    const out = await service.deliver(itemOf(bytes.length), new Blob([bytes]).stream(), new AbortController().signal)
    assert.equal(out.get('alice@example.com')?.outcome, 'stored')
    assert.equal(await stored(store, 'alice', 'INBOX'), bytes.toString())
    assert.deepEqual(fs.readdirSync(dir), [], 'the spool file is unlinked and closed')
  })

  it('fails the delivery when the spool cannot be written', async () => {
    const { service } = setup({ maxInMemory: MIB, spoolDir: path.join(tmp, 'missing') })
    await assert.rejects(service.deliver(itemOf(bytes.length), new Blob([bytes]).stream()), /ENOENT/)
  })

  it('a size hint under the real size: the message moves to the spool once it outgrows the limit', async () => {
    const { service, store } = setup({ maxInMemory: MIB, spoolDir: tmp })
    const out = await service.deliver(itemOf(100), new Blob([bytes]).stream())
    assert.equal(out.get('alice@example.com')?.outcome, 'stored')
    assert.equal(await stored(store, 'alice', 'INBOX'), bytes.toString())
  })

  it('an aborted delivery stops copying to the spool and releases it', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'spool-'))
    const { service } = setup({ maxInMemory: MIB, spoolDir: dir })
    const ac = new AbortController()
    ac.abort(new Error('delivery drained'))
    await assert.rejects(
      service.deliver(itemOf(bytes.length), new Blob([bytes]).stream(), ac.signal),
      /delivery drained/,
    )
    assert.deepEqual(fs.readdirSync(dir), [])
  })

  it('the Sieve run and a redirect see the whole streamed message, and the delivery context its index', async () => {
    const seen: { body: string; subject: string | null }[] = []
    const sieve: SieveRunner = {
      script: async () => ({ id: 'main', source: 'redirect' }),
      run: async (_script, input) => {
        seen.push({ body: await text(await input.body()), subject: input.index.envelope.subject })
        return [{ action: 'keep' }, { action: 'redirect', address: 'far@elsewhere.test', copy: true }]
      },
    }
    const indices: (string | null)[] = []
    const plugin = definePluginFor<DeliverHooks>()({
      name: 'sees-index',
      hooks: { deliver_classify: (ctx) => void indices.push(ctx.delivery.index.envelope.subject) },
    })
    const kernel = createTestKernel<DeliverHooks>({ hooks: deliverHookTable, plugins: [plugin] }).kernel
    const { service, store, forwards } = setup({ maxInMemory: MIB, spoolDir: tmp, sieve, kernel })
    const out = await service.deliver(itemOf(bytes.length), sourceOf(bytes))
    assert.equal(out.get('alice@example.com')?.outcome, 'stored')
    assert.equal(seen[0]?.body, bytes.toString())
    assert.equal(seen[0]?.subject, 'large')
    assert.deepEqual(indices, ['large'])
    assert.equal(await text(await (forwards[0] as ForwardRequest).body()), bytes.toString())
    assert.equal(await stored(store, 'alice', 'INBOX'), bytes.toString())
  })

  it('is read once when nothing needs its index (no script, no deliver hook), and once more for each pass that does', async () => {
    let opens = 0
    const source: MessageSource = {
      open: async () => {
        opens++
        return new Blob([bytes]).stream()
      },
    }
    // no script for the account: only the blob write reads the message; the store builds its index itself
    const plain = setup({ maxInMemory: MIB, spoolDir: tmp, sieve: { script: async () => null, run: async () => [] } })
    assert.equal(
      (await plain.service.deliver(itemOf(bytes.length), source)).get('alice@example.com')?.outcome,
      'stored',
    )
    assert.equal(opens, 1)
    const plugin = definePluginFor<DeliverHooks>()({
      name: 'reads-index',
      hooks: { deliver_classify: (ctx) => void assert.equal(ctx.delivery.index.size, bytes.length) },
    })
    const kernel = createTestKernel<DeliverHooks>({ hooks: deliverHookTable, plugins: [plugin] }).kernel
    const hooked = setup({ maxInMemory: MIB, spoolDir: tmp, kernel })
    assert.equal(
      (await hooked.service.deliver(itemOf(bytes.length), source)).get('alice@example.com')?.outcome,
      'stored',
    )
    assert.equal(opens, 3, 'one pass for the index the hook reads, one for the blob write')
  })

  it('a Sieve edit replaces the streamed message with the edited bytes', async () => {
    const edited = Buffer.from('Subject: edited\r\n\r\nsmall again\r\n')
    const sieve: SieveRunner = {
      script: async () => ({ id: 'main', source: 'edit' }),
      run: async (): Promise<readonly SieveAction[]> => [
        { action: 'edit', size: edited.length, open: async () => new Blob([edited]).stream() },
        { action: 'keep' },
      ],
    }
    const { service, store, forwards } = setup({ maxInMemory: MIB, spoolDir: tmp, sieve })
    const out = await service.deliver(itemOf(bytes.length), sourceOf(bytes))
    assert.equal(out.get('alice@example.com')?.outcome, 'stored')
    assert.equal(await stored(store, 'alice', 'INBOX'), edited.toString())
    assert.equal(forwards.length, 0)
  })

  it('deliver_encrypt transforms a streamed message chunk by chunk', async () => {
    const plugin = definePluginFor<DeliverHooks>()({
      name: 'encrypt',
      hooks: {
        deliver_encrypt: (_ctx, bytes) =>
          bytes.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform: (chunk, out) => out.enqueue(new Uint8Array(chunk).map((b) => b ^ 0x55)),
            }),
          ),
      },
    })
    const kernel = createTestKernel<DeliverHooks>({ hooks: deliverHookTable, plugins: [plugin] }).kernel
    const { service, store } = setup({ maxInMemory: MIB, spoolDir: tmp, kernel })
    const out = await service.deliver(itemOf(bytes.length), sourceOf(bytes))
    assert.equal(out.get('alice@example.com')?.outcome, 'stored')
    const expected = Buffer.from(bytes.map((b) => b ^ 0x55)).toString('latin1')
    assert.equal(await storedLatin1(store, 'alice', 'INBOX'), expected)
  })
})

/** The stored message's bytes as a latin1 string (byte for byte). */
async function storedLatin1(store: StoreService, account: string, mailbox: string): Promise<string> {
  const s = await store.open(account as never)
  try {
    const mb = (await s.mailboxes()).find((m) => m.name === mailbox) as { id: MailboxId }
    const parts: Buffer[] = []
    for await (const page of s.fetchMeta(mb.id, uidSet([1]), ['blob', 'size'], {}))
      for (const m of page) {
        const stream = await s.openPart({ blob: m.blob as never, start: 0, end: m.size as number })
        parts.push(Buffer.from(await new Response(stream).arrayBuffer()))
      }
    return Buffer.concat(parts).toString('latin1')
  } finally {
    await s.close()
  }
}

describe('deliver: memory stays bounded', () => {
  v8.setFlagsFromString('--expose-gc')
  const gc = vm.runInNewContext('gc') as () => void
  /** Heap and external (Buffer) bytes in use, after a collection. */
  const used = () => {
    for (let i = 0; i < 3; i++) gc()
    const m = process.memoryUsage()
    return m.heapUsed + m.external
  }

  it('a 64 MB message is delivered from a stream and from a re-openable source within a bounded heap', async () => {
    const size = 64 * MIB
    const file = path.join(tmp, 'big.eml')
    const line = Buffer.from(`${'y'.repeat(78)}\r\n`)
    const block = Buffer.concat(Array.from({ length: MIB / line.length }, () => line))
    const fd = fs.openSync(file, 'w')
    try {
      fs.writeSync(fd, 'From: sender@example.net\r\nSubject: big\r\n\r\n')
      for (let n = 0; n < size; n += block.length) fs.writeSync(fd, block)
    } finally {
      fs.closeSync(fd)
    }
    const total = fs.statSync(file).size
    // `commit` runs while delivery still holds whatever it holds of the message: memory is measured there
    let live = 0
    const store = createStoreService({
      driver: createMemoryDriver(),
      blobs: discardingBlobs(() => {
        live = used()
      }),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
    })
    const { service } = setup({ maxInMemory: MIB, spoolDir: tmp }, store)
    const outcome = (m: ReadonlyMap<string, RecipientOutcome>) => m.get('alice@example.com')?.outcome
    try {
      const fromFile = (): MessageSource => ({
        open: async () => Readable.toWeb(fs.createReadStream(file)) as ReadableStream<Uint8Array>,
      })
      const before = used()
      assert.equal(outcome(await service.deliver(itemOf(total), fromFile())), 'stored')
      const reopenLive = live - before
      assert.equal(
        outcome(
          await service.deliver(itemOf(total), Readable.toWeb(fs.createReadStream(file)) as ReadableStream<Uint8Array>),
        ),
        'stored',
      )
      const spoolLive = live - before
      // before this streamed, the whole message was read into memory first: at least its size, plus the index pass
      assert.ok(
        reopenLive < 16 * MIB && spoolLive < 16 * MIB,
        `a ${(total / MIB).toFixed(0)} MiB message was delivered with ${(Math.max(reopenLive, spoolLive) / MIB).toFixed(1)} MiB more memory in use (re-opened ${(reopenLive / MIB).toFixed(1)}, spooled ${(spoolLive / MIB).toFixed(1)})`,
      )
    } finally {
      await service.close?.()
      await store.close()
    }
  })
})
