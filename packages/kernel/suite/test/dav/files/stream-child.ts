import { filesServer } from './support.ts'

/**
 * A server in a process of its own, for the test that measures its memory: it reports its port, answers `mem` with what
 * it still references after a collection (a buffered body stays referenced, one in flight does not) and its RSS.
 */
const dir = process.env.BLOB_DIR
const s = await filesServer({
  files: { limits: { max_file_size: '4GiB' } },
  ...(dir && { store: { main: { driver: 'memory', blob: 'fs', search: 'none', fsync: false }, fs: { dir } } }),
})
process.on('message', (m) => {
  if (m === 'mem') {
    globalThis.gc?.()
    const u = process.memoryUsage()
    process.send?.({ rss: u.rss, retained: u.heapUsed + u.arrayBuffers })
  } else if (m === 'stop') void s.stop().then(() => process.exit(0))
})
process.send?.({ port: s.port })
