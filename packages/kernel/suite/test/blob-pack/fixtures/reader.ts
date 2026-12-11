// A second process on one pack dir (test/read-cache.test.ts). One JSON command per stdin line, one JSON answer per
// line on stdout. `fds` is the number of the process's open file descriptors: a segment's read handle shows in it.
import { readdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { BlobId } from 'haraka/core'
import { createPackBlobStore, type PackBlobStore } from '../../../src/blob-pack/index.ts'

const fds = () => readdirSync('/dev/fd').length
const answer = (o: object) => process.stdout.write(`${JSON.stringify(o)}\n`)

let store: PackBlobStore | null = null
for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line) as { cmd: string; dir?: string; id?: BlobId }
  if (cmd.cmd === 'open') {
    store = await createPackBlobStore({ dir: cmd.dir as string, fsync: false })
    answer({ fds: fds() })
  } else if (cmd.cmd === 'read') {
    for await (const _ of await (store as PackBlobStore).get(cmd.id as BlobId)) {
      // drained
    }
    answer({ fds: fds() })
  } else if (cmd.cmd === 'close') {
    await store?.close()
    answer({})
    break
  }
}
