import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import type { AccountId } from 'haraka/core'
import { filesServiceRef } from '#files'
import { storeMaintenanceRef } from '../src/store-maintenance.ts'
import { start } from '../../haraka/test/support.ts'

const ORIGIN = { protocol: 'system', principal: null, session: null } as const

describe('the store service schedules its maintenance', () => {
  it('runs the files sweep and the blob GC at their intervals and logs them', async () => {
    const s = await start({
      services: ['store'],
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' }, gc: { interval: '1s' } },
      files: { trash: { sweep_interval: '1s' } },
    })
    try {
      const files = await s.server.services.get(filesServiceRef).open('alice' as AccountId)
      const root = await files.root()
      const { node } = await files.put({ parent: root.id, name: 'a.txt' }, new Blob(['bytes']).stream(), {
        origin: ORIGIN,
      })
      await files.destroy([node.id], false, { onExists: 'fail', origin: ORIGIN, atomic: false })
      const maintenance = s.server.services.get(storeMaintenanceRef)
      await waitFor(
        async () => {
          const { gc, sweep } = await maintenance.status()
          return gc.lastOkAt !== null && sweep.lastOkAt !== null
        },
        'both jobs to have run',
        { intervalMs: 50 },
      )
      assert.match(s.log.text(), /files sweep: purged 1 rows \(5 bytes\) in 1 accounts/)
      assert.match(s.log.text(), /store gc: removed 0 blobs \(0 bytes\)/)
      const rec = s.log.records.find((r) => /store gc:/.test(r.msg))
      assert.deepEqual([rec?.level, rec?.scope, rec?.origin], ['info', 'admin', 'store'])
    } finally {
      await s.stop()
    }
  })

  it('does not schedule a job whose interval is 0', async () => {
    const s = await start({
      services: ['store'],
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' }, gc: { interval: '0' } },
      files: { trash: { sweep_interval: '1s' } },
    })
    try {
      const maintenance = s.server.services.get(storeMaintenanceRef)
      await waitFor(async () => (await maintenance.status()).sweep.lastOkAt !== null, 'the sweep', { intervalMs: 50 })
      assert.deepEqual((await maintenance.status()).gc, {
        lastRunAt: null,
        lastOkAt: null,
        lastError: null,
        intervalMs: 0,
      })
    } finally {
      await s.stop()
    }
  })
})
