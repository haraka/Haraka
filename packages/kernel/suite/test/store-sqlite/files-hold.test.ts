import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { createFilesService, createInProcessNotifier, createMemoryBlobStore } from '#store'
import type { FilesHarness } from '../../../../../conformance/files/kit.ts'
import { sqliteFilesHarness, sqliteProcessFilesHarness } from '../../../../../conformance/files/sqlite-service.ts'

const SYSTEM = { protocol: 'system', principal: null, session: null } as const
const ALICE = 'alice' as AccountId

// A legal hold keeps what a write replaces: the hold flag travels from the service to the driver, in the same process
// and over the store processes' socket.
for (const harness of [sqliteFilesHarness, sqliteProcessFilesHarness] satisfies FilesHarness[]) {
  describe(`legal hold over ${harness.name}`, () => {
    it('keeps the replaced versions as hidden rows and deletes them once the hold is released', async () => {
      const clock = { t: 1_000_000_000 }
      const instance = await harness.open({ now: () => clock.t })
      let held = true
      const files = createFilesService({
        driver: instance.driver,
        blobs: createMemoryBlobStore(),
        notifier: createInProcessNotifier(),
        hold: { held: async () => held },
        now: () => clock.t,
        ...(instance.ensureAccount ? { ensureAccount: instance.ensureAccount } : {}),
      })
      try {
        const store = await files.open(ALICE)
        const root = await store.root()
        const put = async (text: string) =>
          (await store.put({ parent: root.id, name: 'draft.txt' }, new Blob([text]).stream(), { origin: SYSTEM })).node
        const v1 = await put('version one')
        const v2 = await put('version two!')
        const v3 = await put('version three')

        assert.deepEqual(await store.usage(), { bytes: v3.size, nodes: 1 })
        assert.deepEqual(await store.verify(), [])
        const named = new Set<string>()
        for await (const page of files.blobs(ALICE)) for (const id of page) named.add(id)
        assert.deepEqual([...named].sort(), [v1.blob, v2.blob, v3.blob].sort())
        assert.deepEqual(await files.sweep(ALICE), { purged: 0, freedBytes: 0 })

        held = false
        assert.deepEqual(await files.sweep(ALICE), { purged: 2, freedBytes: v1.size + v2.size })
        const left = new Set<string>()
        for await (const page of files.blobs(ALICE)) for (const id of page) left.add(id)
        assert.deepEqual([...left], [v3.blob])
        assert.deepEqual(await store.verify(), [])
      } finally {
        await files.close()
        await instance.destroy()
      }
    })
  })
}
