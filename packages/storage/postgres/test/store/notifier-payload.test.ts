import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import type { AccountId } from 'haraka/core'
import { type ChangeBeacon, isResyncBeacon } from 'haraka-suite/store'
import { createPostgresNotifier } from '#store'
import { waitFor } from '@haraka/testing'
import pg from 'pg'

// no server: the LISTEN client connects and listens without one, and the test plays the server's notifications
const { connect, query } = pg.Client.prototype
const clients: pg.Client[] = []
pg.Client.prototype.connect = async function (this: pg.Client) {
  clients.push(this)
} as unknown as typeof connect
pg.Client.prototype.query = (async () => ({ rows: [] })) as unknown as typeof query
after(() => {
  pg.Client.prototype.connect = connect
  pg.Client.prototype.query = query
})

test('a NOTIFY on the channel that is not a beacon is ignored, and the next beacon still arrives', async () => {
  const n = createPostgresNotifier({ connectionString: 'postgres://nowhere.invalid/x' })
  const got: ChangeBeacon[] = []
  n.subscribe('alice' as AccountId, { type: 'account' }, (b) => got.push(b))
  await waitFor(() => got.length === 1, 'the resync beacon')
  assert.ok(isResyncBeacon(got[0] as ChangeBeacon))
  const client = clients[0] as pg.Client
  const notify = (payload: string) => client.emit('notification', { channel: 'haraka_store', processId: 1, payload })
  for (const bad of [
    '{not json',
    'null',
    '{"a":"alice"}',
    '{"a":"alice","m":1,"s":"7","t":[]}',
    '{"a":"alice","m":null,"s":7,"t":[]}',
    '{"a":"alice","m":null,"s":"x","t":[]}',
    '{"a":"alice","m":null,"s":"7","t":"flags"}',
  ])
    notify(bad)
  client.emit('notification', { channel: 'haraka_store', processId: 1 })
  notify(JSON.stringify({ a: 'alice', m: null, s: '7', t: ['flags'] }))
  notify(JSON.stringify({ a: 'alice', m: '1', s: '8', t: ['append'] }))
  assert.deepEqual(got.slice(1), [
    { account: 'alice', mailbox: null, modseq: 7n, types: ['flags'] },
    { account: 'alice', mailbox: '1', modseq: 8n, types: ['append'] },
  ])
  await n.close()
})
