import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { filesServiceRef } from '#files'
import { createServer, suite } from 'haraka-suite'
import { main } from '../../haraka/src/cli.ts'
import { recordSink } from '../../haraka/test/support.ts'

let root: string
let server: Awaited<ReturnType<typeof createServer>>

async function cli(args: string[]) {
  const out: string[] = []
  const err: string[] = []
  const code = await main(
    [...args, '-c', root],
    { out: (t) => void out.push(t), err: (t) => void err.push(t), fetch: (...a) => fetch(...a) },
    [suite],
  )
  return { code, out: out.join(''), err: err.join('') }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-store-gc-'))
  const cfg = path.join(root, 'config')
  fs.mkdirSync(cfg)
  const files: Record<string, string> = {
    me: 'mx.test\n',
    services: 'store\n',
    'http.ini': '[main]\nport=0\n[admin]\ntoken=t0k3n\n',
    'smtp.ini': '[main]\nnodes=0\n',
    'store.ini': '[main]\ndriver=memory\nblob=memory\nsearch=none\n',
  }
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), t)
  server = await createServer({ config: { dir: cfg, watch: false }, log: { sinks: [recordSink()] } })
  await server.listen()
  fs.writeFileSync(path.join(cfg, 'http.ini'), `[main]\nport=${server.http?.port}\n[admin]\ntoken=t0k3n\n`)
  const files_ = await server.services.get(filesServiceRef).open('alice' as AccountId)
  const top = await files_.root()
  await files_.put({ parent: top.id, name: 'a.txt' }, new Blob(['kept']).stream(), {
    origin: { protocol: 'system', principal: null, session: null },
  })
})
after(async () => {
  await server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('haraka store gc', () => {
  it('prints what the server removed; a dry run prints what it would', async () => {
    assert.deepEqual(await cli(['store', 'gc']), { code: 0, out: 'removed 0 blobs (0 bytes)\n', err: '' })
    assert.deepEqual(await cli(['store', 'gc', '--dry-run']), {
      code: 0,
      out: 'would remove up to 0 blobs (0 bytes)\n',
      err: '',
    })
  })

  it('refuses extra arguments with the usage', async () => {
    const r = await cli(['store', 'gc', 'now'])
    assert.equal(r.code, 2)
    assert.match(r.err, /gc \[--dry-run\]/)
  })
})
