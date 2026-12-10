import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { saslServiceRef } from '@haraka/auth'
import { createConfigLoader } from '@haraka/config/schema'
import { type AccountId, createLogger, type MailboxId } from '@haraka/core'
import { type StoreService, storeServiceRef } from '@haraka/store'
import { waitFor } from '@haraka/testing'
import { fixtureSasl } from '../../../protocols/imap/test/support/fixtures.ts'
import { startSharedStore } from '../src/store-service.ts'
import { Imap, type Started, start, tlsCert, tlsKey } from '../../haraka/test/support.ts'

/** NOOPs until the session reports the new message; returns that NOOP's response. */
function noopUntilExists(imap: Imap, tag: string): Promise<string> {
  let i = 0
  return waitFor(
    async () => {
      const r = await imap.run(`${tag}${i++}`, 'NOOP')
      return /^\* 1 EXISTS\r$/m.test(r) && r
    },
    'a NOOP to report the new message',
    { intervalMs: 20 },
  )
}

describe('IMAP \\Recent with workers (smtp.ini nodes > 0)', () => {
  it('gives a new message \\Recent in one session, not one per worker (RFC 3501 §2.3.2)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-recent-'))
    const store = {
      main: { driver: 'sqlite', blob: 'fs', search: 'none' },
      sqlite: { dir: path.join(dir, 'accounts') },
      fs: { dir: path.join(dir, 'blobs') },
      processes: { count: 1, socket_dir: path.join(dir, 's') },
    }
    const loader = createConfigLoader(
      { kind: 'objects', objects: { store }, env: false },
      createLogger({ sinks: [] }, { scope: 'config' }),
    )
    const shared = await startSharedStore(loader, dir, createLogger({ sinks: [] }, { scope: 'supervisor' }))
    const workers: Started[] = []
    const sessions: Imap[] = []
    try {
      process.env.HARAKA_WORKER = '1'
      try {
        for (let i = 0; i < 2; i++)
          workers.push(
            await start(
              {
                services: ['store', '@haraka/imap'],
                store,
                imap: { main: { login_requires_tls: false }, listener: { imap: '127.0.0.1:0', imaps: '127.0.0.1:0' } },
                tls: { main: { key: tlsKey.toString(), cert: tlsCert.toString() } },
              },
              { services: [{ ref: saslServiceRef, impl: fixtureSasl({ bob: 'pw' }, { plaintext: true }) }] },
            ),
          )
      } finally {
        delete process.env.HARAKA_WORKER
      }
      const bob = 'bob' as AccountId
      const [one, two] = workers.map((w) => w.server.services.get(storeServiceRef)) as [StoreService, StoreService]
      await one.ensureAccount(bob)
      for (const w of workers) {
        const imap = await Imap.connect(w.server.listeners.find((l) => l.name === 'imap')?.port as number)
        sessions.push(imap)
        await imap.until(/^\* OK/)
        await imap.run('a1', 'LOGIN bob pw')
        assert.match(await imap.run('a2', 'SELECT INBOX'), /^\* 0 RECENT\r$/m)
      }

      const writing = await two.open(bob)
      const inbox = (await writing.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
      const blob = writing.blobWriter()
      await blob.write(Buffer.from('Subject: recent\r\n\r\nbody\r\n'))
      await writing.append(inbox, [{ blob: await blob.commit(), flags: [], internalDate: Date.now() }], {
        protocol: 'imap',
        session: null,
      })
      await writing.close()

      const recent: string[] = []
      for (const imap of sessions) {
        const noop = await noopUntilExists(imap, 'n')
        assert.match(noop, /^\* 1 EXISTS\r$/m)
        recent.push(/^\* (\d+) RECENT\r$/m.exec(noop)?.[1] as string)
        const flags = await imap.run('f', 'FETCH 1 (FLAGS)')
        recent.push(/\\Recent/.test(flags) ? 'flag' : 'none')
      }
      assert.deepEqual(recent, ['1', 'flag', '0', 'none'])
    } finally {
      for (const s of sessions) s.socket.destroy()
      for (const w of workers) await w.stop()
      await shared.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
