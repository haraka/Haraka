import path from 'node:path'
import { after } from 'node:test'
import { queueStoreConformance } from '../../../../../conformance/server/queue/kit.ts'
import { createPostgresQueueStore, type PostgresQueueStore } from '../../src/queue/index.ts'
import { freshQueue, queueDb } from './fixtures/db.ts'

const HOST_MODULE = path.join(import.meta.dirname, 'fixtures', 'host.ts')
const db = queueDb()
after(() => db.stop())

queueStoreConformance('postgres', {
  async open(opts) {
    const ref = await freshQueue(await db.url())
    const opened: PostgresQueueStore[] = []
    const open = (o: typeof opts) => {
      const s = createPostgresQueueStore({ url: ref.url, schema: ref.schema, dir: ref.dir, ...o })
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
      host: { module: HOST_MODULE, ref: JSON.stringify({ url: ref.url, schema: ref.schema, dir: ref.dir }) },
      async destroy() {
        await Promise.all(opened.map((s) => s.close()))
        await ref.destroy()
      },
    }
  },
})
