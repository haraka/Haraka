import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { filesServiceRef } from '#files'
import { sharingServiceRef } from '#store'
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
