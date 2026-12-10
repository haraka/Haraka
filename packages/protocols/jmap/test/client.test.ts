import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { Client } from 'jmap-client-ts'
import { FetchTransport } from 'jmap-client-ts/lib/utils/fetch-transport.js'
import { type Harness, harness, message } from './support.ts'

/** Interop with jmap-client-ts (MIT), an independent JMAP client, through its own fetch transport. */
describe('jmap-client-ts against the server', () => {
  let h: Harness
  let client: Client
  before(async () => {
    h = await harness()
    client = new Client({
      sessionUrl: `${h.url}/.well-known/jmap`,
      accessToken: 'alice-token',
      transport: new FetchTransport(fetch),
    })
    await client.fetchSession()
  })
  after(() => h.close())

  it('reads the session and mailboxes', async () => {
    assert.deepEqual(client.getAccountIds(), ['acc-alice'])
    const boxes = await client.mailbox_get({ accountId: client.getFirstAccountId(), ids: null })
    assert.ok(boxes.list.some((m) => m.role === 'inbox'))
  })

  it('queries, reads and flags mail, then follows the changes', async () => {
    const accountId = client.getFirstAccountId()
    await h.deliver(message({ subject: 'from the client test', body: 'interop body' }))
    const q = await client.email_query({ accountId, filter: { subject: 'client test' } })
    assert.equal(q.ids.length, 1)
    const id = q.ids[0] as string
    const got = await client.email_get({ accountId, ids: [id], properties: ['subject', 'keywords', 'preview'] })
    assert.equal(got.list[0]?.subject, 'from the client test')
    const set = await client.email_set({ accountId, update: { [id]: { 'keywords/$seen': true } } })
    assert.ok(set.updated && id in set.updated)
    const ch = await client.email_changes({ accountId, sinceState: got.state })
    assert.deepEqual(ch.updated, [id])
    const mc = await client.mailbox_changes({ accountId, sinceState: '0' })
    assert.ok(mc.updated.length > 0 || mc.created.length > 0)
  })
})
