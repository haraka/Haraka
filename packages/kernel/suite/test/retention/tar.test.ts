import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import { tarStream } from '../../src/retention/tar.ts'

describe('tarStream', () => {
  it('writes an archive tar extracts, with names past 100 bytes and sizes off a block', async () => {
    const long = `calendar/${'x'.repeat(130)}/${'y'.repeat(40)}.ics`
    const files = [
      { name: 'manifest.json', bytes: Buffer.from('{}\n') },
      { name: 'mail/a/1-1.eml', bytes: Buffer.alloc(1024, 'a') },
      { name: long, bytes: Buffer.from('BEGIN:VCALENDAR') },
      { name: 'empty', bytes: new Uint8Array() },
    ]
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-tar-'))
    try {
      const archive = path.join(dir, 'x.tar')
      async function* gen() {
        yield* files
      }
      fs.writeFileSync(archive, Buffer.from(await new Response(tarStream(gen(), 1_700_000_000_000)).arrayBuffer()))
      await promisify(execFile)('tar', ['-xf', archive, '-C', dir])
      for (const f of files) assert.deepEqual(fs.readFileSync(path.join(dir, f.name)), Buffer.from(f.bytes), f.name)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('errors the stream when a file cannot be read, so a client never gets a complete-looking archive', async () => {
    async function* gen() {
      yield { name: 'a', bytes: Buffer.from('a') }
      throw new Error('disk gone')
    }
    await assert.rejects(new Response(tarStream(gen(), 0)).arrayBuffer(), /disk gone/)
  })
})
