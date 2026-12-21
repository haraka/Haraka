import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { filesServiceRef } from '#files'
import {
  createFilesService,
  createInProcessNotifier,
  filesBeaconAccount,
  isFilesBeaconAccount,
  createMemoryBlobStore,
  createMemoryFilesDriver,
  type FilesDriver,
  sharingServiceRef,
  StoreError,
} from '#store'
import { start } from '../../../haraka/test/support.ts'

const memory = { main: { driver: 'memory', blob: 'memory', search: 'none' } }
const ORIGIN = { protocol: 'system', principal: null, session: null } as const

describe('the files service of the store service', () => {
  it('is provided on the memory store and serves a file through the files ref', async () => {
    const s = await start({ services: ['store'], store: memory })
    try {
      const files = await s.server.services.get(filesServiceRef).open('alice' as AccountId)
      const root = await files.root()
      const r = await files.put({ parent: root.id, name: 'hello.txt' }, new Blob(['hi']).stream(), { origin: ORIGIN })
      assert.equal(r.created, true)
      assert.equal(await new Response((await files.read(r.node.id)).stream).text(), 'hi')
      assert.ok(s.server.services.find(sharingServiceRef))
    } finally {
      await s.stop()
    }
  })

  it('applies files.ini: max_file_size and enabled = false', async () => {
    const small = await start({ services: ['store'], store: memory, files: { limits: { max_file_size: '4B' } } })
    try {
      const files = await small.server.services.get(filesServiceRef).open('alice' as AccountId)
      const root = await files.root()
      await assert.rejects(
        files.put({ parent: root.id, name: 'big' }, new Blob(['12345']).stream(), { origin: ORIGIN }),
        (err: { code?: string }) => err.code === 'FILES_TOO_BIG',
      )
    } finally {
      await small.stop()
    }
    const off = await start({ services: ['store'], store: memory, files: { main: { enabled: false } } })
    try {
      assert.equal(off.server.services.find(filesServiceRef), undefined)
    } finally {
      await off.stop()
    }
  })
})

describe('a store process that is away', () => {
  it('turns the storage failure of an open, a batch, an upload and a lock into a temporary files error', async () => {
    const away = () => new StoreError('STORE_UNAVAILABLE', 'store process away', { temporary: true })
    const inner = createMemoryFilesDriver()
    const driver: FilesDriver = {
      ...inner,
      async open(account, seed, signal) {
        if (account === ('down' as AccountId)) throw away()
        const d = await inner.open(account, seed, signal)
        return {
          ...d,
          apply: async () => {
            throw away()
          },
          put: async () => {
            throw away()
          },
          lock: async () => {
            throw away()
          },
        }
      },
    }
    const svc = createFilesService({ driver, blobs: createMemoryBlobStore(), notifier: createInProcessNotifier() })
    const temporary = (err: unknown) =>
      (err as { code?: string }).code === 'FILES_UNAVAILABLE' && (err as { temporary?: boolean }).temporary === true
    await assert.rejects(svc.open('down' as AccountId), temporary)
    const files = await svc.open('alice' as AccountId)
    const root = (await files.root()).id
    const A = { onExists: 'fail', atomic: false, origin: ORIGIN } as const
    await assert.rejects(files.apply([{ op: 'mkdir', parent: root, name: 'x' }], A), temporary)
    await assert.rejects(
      files.put({ parent: root, name: 'x' }, new Blob(['x']).stream(), { origin: ORIGIN }),
      temporary,
    )
    await assert.rejects(
      files.lock({ parent: root, name: 'x' }, { principal: 'p' as never, infinite: false, timeoutSeconds: null }, A),
      temporary,
    )
  })
})

describe('files beacons', () => {
  it('keep their own account key', () => {
    assert.equal(isFilesBeaconAccount(filesBeaconAccount('alice' as AccountId)), true)
    assert.equal(isFilesBeaconAccount('alice' as AccountId), false)
  })
})
