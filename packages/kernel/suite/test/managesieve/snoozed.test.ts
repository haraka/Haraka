import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import { metadataScriptStore, refuseSnoozedFileinto } from '#sieve'
import { createInProcessNotifier, createMemoryBlobStore, createMemoryDriver, createStoreService } from '#store'
import { Client, plain, type Server, startServer } from './support.ts'

const servers: Server[] = []
after(async () => {
  for (const s of servers) await s.close()
})

const lit = (s: string) => `{${Buffer.byteLength(s)}+}\r\n${s}`

describe('ManageSieve and a fileinto of the snoozed mailbox', () => {
  it('refuses PUTSCRIPT and CHECKSCRIPT with the reason, and takes other folders', async () => {
    const store = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
    })
    await store.ensureAccount('alice' as AccountId)
    const mail = await store.open('alice' as AccountId)
    await mail.createMailbox('Later', { specialUse: ['\\Snoozed'] }, { protocol: 'admin', session: null })
    await mail.close()
    const s = await startServer({ scripts: metadataScriptStore(store), refuse: refuseSnoozedFileinto(store) })
    servers.push(s)
    const c = await Client.connect(s.port)
    assert.match(await c.command(`AUTHENTICATE "PLAIN" "${plain('alice', 'secret')}"`), /^OK/)
    const bad = 'require ["fileinto"];\r\nfileinto "Later";\r\n'
    const reason =
      /^NO "fileinto \\"Later\\" files mail into the Snoozed mailbox, which only snoozing fills; file into another folder"\r\n$/
    assert.match(await c.command(`PUTSCRIPT "bad" ${lit(bad)}`), reason)
    assert.match(await c.command(`CHECKSCRIPT ${lit(bad)}`), reason)
    assert.equal(await c.command('LISTSCRIPTS'), 'OK\r\n')
    const good = 'require ["fileinto"];\r\nfileinto "Work";\r\n'
    assert.equal(await c.command(`CHECKSCRIPT ${lit(good)}`), 'OK\r\n')
    assert.equal(await c.command(`PUTSCRIPT "good" ${lit(good)}`), 'OK\r\n')
  })
})
