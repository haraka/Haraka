import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef, saslServiceRef } from '@haraka/auth'
import { createS3Client } from '@haraka/blob-s3'
import type { AccountId } from '@haraka/core'
import { storeServiceRef } from '@haraka/store'
import { freshSchema, lazyPostgres } from '../../../../conformance/store/postgres.ts'
import { type S3Mock, startS3Mock } from '../../../storage/blob-s3/test/s3mock.ts'
import { memoryDirectory } from '../../../services/deliver/test/support/directory.ts'
import { memoryQueue } from '../../../services/deliver/test/support/memory-queue.ts'
import { fixtureSasl } from '../../../protocols/imap/test/support/fixtures.ts'
import { Client, Imap, type Started, start, tlsCert, tlsKey } from './support.ts'

/**
 * A cluster (docs/guide): two servers share one Postgres (mail store, search index, LISTEN/NOTIFY) and one
 * S3-compatible bucket. Node A delivers over SMTP; node B's IMAP IDLE sees the message and reads its bytes.
 */
describe('two nodes on Postgres + S3', () => {
  const pg = lazyPostgres()
  let s3: S3Mock
  let a: Started
  let b: Started
  before(async () => {
    const [url, mock] = await Promise.all([pg.url(), startS3Mock('haraka-v4-x-wiring-s3')])
    s3 = mock
    const credentials = { accessKeyId: 'test', secretAccessKey: 'test' }
    await createS3Client({ endpoint: s3.endpoint, bucket: 'mail', forcePathStyle: true, ...credentials }).createBucket()
    const store = {
      main: { driver: 'postgres', blob: 's3', search: 'postgres', notifier: 'postgres' },
      postgres: { url, schema: freshSchema(), channel: 'x_wiring' },
      search: { schema: freshSchema() },
      s3: {
        endpoint: s3.endpoint,
        bucket: 'mail',
        access_key_id: 'test',
        secret_access_key: 'test',
        prefix: 'blobs/',
        force_path_style: true,
      },
    }
    const directory = memoryDirectory({
      principals: [{ name: 'bob', emails: ['bob@local.test'] }],
      domains: [{ name: 'local.test' }],
    })
    a = await start(
      { services: ['store', 'smtp', 'deliver'], store },
      { queue: memoryQueue(), services: [{ ref: directoryServiceRef, impl: directory }] },
    )
    b = await start(
      {
        services: ['store', '@haraka/imap'],
        store,
        imap: {
          main: { login_requires_tls: false },
          listener: { imap: '127.0.0.1:0', imaps: '127.0.0.1:0' },
        },
        tls: { main: { key: tlsKey.toString(), cert: tlsCert.toString() } },
      },
      { services: [{ ref: saslServiceRef, impl: fixtureSasl({ bob: 'pw' }, { plaintext: true }) }] },
    )
  })
  after(async () => {
    await a?.stop()
    await b?.stop()
    await s3?.stop()
    await pg.stop()
  })

  it('mail delivered on node A appears over IMAP IDLE on node B, searchable, with its body from S3', async () => {
    await b.server.services.get(storeServiceRef).ensureAccount('bob' as AccountId)
    const imap = await Imap.connect(b.server.listeners.find((l) => l.name === 'imap')?.port as number)
    await imap.until(/^\* OK/)
    await imap.run('a1', 'LOGIN bob pw')
    assert.match(await imap.run('a2', 'SELECT INBOX'), /\* 0 EXISTS/)
    imap.socket.write('a3 IDLE\r\n')
    await imap.until(/^\+ /m)

    const smtp = await Client.connect(a.port)
    await smtp.read()
    await smtp.send('EHLO c.test')
    await smtp.send('MAIL FROM:<far@remote.test>')
    assert.match(await smtp.send('RCPT TO:<bob@local.test>'), /^250 /)
    await smtp.send('DATA')
    smtp.write('Subject: across the cluster\r\n\r\nzebracrossing\r\n.\r\n')
    assert.match(await smtp.read(), /^250 /)
    smtp.close()

    await imap.until(/^\* 1 EXISTS\r$/m)
    imap.socket.write('DONE\r\n')
    await imap.until(/^a3 OK/m)
    imap.text = ''
    assert.match(await imap.run('a4', 'UID SEARCH TEXT zebracrossing'), /^\* SEARCH 1\r$/m)
    assert.match(await imap.run('a5', 'FETCH 1 BODY.PEEK[TEXT]'), /zebracrossing/)
    await imap.run('a6', 'LOGOUT')
    const page = await createS3Client({
      endpoint: s3.endpoint,
      bucket: 'mail',
      forcePathStyle: true,
      accessKeyId: 'test',
      secretAccessKey: 'test',
    }).listPage('blobs/', null, 10)
    assert.equal(page.objects.length, 1)
  })
})
