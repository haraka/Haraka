import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { queueStoreConformance } from '../../../../../conformance/server/queue/kit.ts'
import { createFsQueueStore, type FsQueueStore } from '../../src/queue/index.ts'

const HOST_MODULE = path.join(import.meta.dirname, 'fixtures', 'fs-host.ts')

// partitioned: one worker, so it owns every item, in its directory p0/
for (const [name, mode] of [
  ['fs', {}],
  ['fs partitioned', { partition: { index: 0, count: 1 } }],
] as const) {
  queueStoreConformance(name, {
    async open(opts) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-'))
      const opened: FsQueueStore[] = []
      const open = (o: typeof opts) => {
        const s = createFsQueueStore({ dir, ...mode, ...o })
        opened.push(s)
        return s.opened.then(() => s)
      }
      const store = await open(opts)
      return {
        store,
        peer: open,
        async restart(o) {
          await store.close()
          return open(o)
        },
        host: { module: HOST_MODULE, ref: JSON.stringify({ dir, ...mode }) },
        async destroy() {
          await Promise.all(opened.map((s) => s.close()))
          await fs.rm(dir, { recursive: true, force: true })
        },
      }
    },
  })
}
