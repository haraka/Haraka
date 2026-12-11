import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { queueStoreConformance } from '../../../../../conformance/server/queue/kit.ts'
import { createSqliteQueueStore, type SqliteQueueStore } from '../../src/queue-sqlite/index.ts'

const HOST_MODULE = path.join(import.meta.dirname, 'fixtures', 'host.ts')

queueStoreConformance('sqlite', {
  async open(opts) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-sqlite-'))
    const opened: SqliteQueueStore[] = []
    const open = (o: typeof opts) => {
      const s = createSqliteQueueStore({ dir, ...o })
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
      host: { module: HOST_MODULE, ref: dir },
      async destroy() {
        await Promise.all(opened.map((s) => s.close()))
        await fs.rm(dir, { recursive: true, force: true })
      },
    }
  },
})
