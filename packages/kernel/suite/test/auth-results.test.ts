import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger } from 'haraka/core'
import { renamingForgedAuthResults, trustedAuthserv } from '../src/auth-results.ts'
import {
  type AccountStore,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
} from '#store'
import { messageIndexer } from '@haraka/message-index'
import type { AccountId } from 'haraka/core'

const log = createLogger({ sinks: [] }, { scope: 'boot' })

test('trusts this server (auth_results.ini, else config/me) and a front MTA of another name', async () => {
  const cases: [Record<string, unknown>, string, readonly string[]][] = [
    [{}, 'mail.example', ['mail.example']],
    [{ auth_results: { main: { authserv_id: 'MX.example' } } }, 'mx.example', ['mx.example']],
    [{ lists: { main: { trusted_authserv_id: 'Front.example' } } }, 'mail.example', ['mail.example', 'front.example']],
    [{ lists: { main: { trusted_authserv_id: 'mail.example' } } }, 'mail.example', ['mail.example']],
  ]
  for (const [objects, own, trusted] of cases) {
    const config = createConfigLoader({ kind: 'objects', objects, env: false }, log)
    try {
      const a = await trustedAuthserv({ config, me: 'Mail.Example' })
      assert.equal(a.own(), own)
      assert.deepEqual(a.trusted(), trusted)
    } finally {
      await config.close()
    }
  }
})

test("a write into another's account renames our fields, keeps a message without them as it is, and fails cleanly", async () => {
  const store = createStoreService({
    driver: createMemoryDriver(),
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
  })
  await store.ensureAccount('a' as AccountId)
  const a: AccountStore = await store.open('a' as AccountId)
  try {
    const put = async (text: string) => {
      const w = a.blobWriter()
      await w.write(Buffer.from(text))
      return { blob: await w.commit(), flags: [], internalDate: 0 }
    }
    const rename = renamingForgedAuthResults(() => 'mx.test')
    const plain = await put('Authentication-Results: other.test; none\r\nSubject: s\r\n\r\nb\r\n')
    assert.equal(await rename(plain, a), plain)
    const forged = await put('Authentication-Results: mx.test; dmarc=pass\r\nSubject: s\r\n\r\nb\r\n')
    const kept = await rename(forged, a)
    const text = await new Response(await a.openPart({ blob: kept.blob.id, start: 0, end: kept.blob.size })).text()
    assert.equal(text, 'Original-Authentication-Results: mx.test; dmarc=pass\r\nSubject: s\r\n\r\nb\r\n')
    const broken = {
      ...a,
      blobWriter: () => ({ ...a.blobWriter(), commit: async () => Promise.reject(new Error('disk')) }),
    }
    await assert.rejects(rename(forged, broken as AccountStore), /disk/)
    // a failing abort must not hide the write's own error
    const stuck = {
      ...a,
      blobWriter: () => ({
        ...a.blobWriter(),
        commit: async () => Promise.reject(new Error('disk')),
        abort: async () => Promise.reject(new Error('abort')),
      }),
    }
    await assert.rejects(rename(forged, stuck as AccountStore), /disk/)
  } finally {
    await a.close()
    await store.close()
  }
})
