import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import { MailModel } from '../../src/webmail/state/mail.ts'
import { ALICE, type Harness, harness } from '../jmap/support.ts'

let h: Harness
let client: JmapClient

before(async () => {
  h = await harness()
  client = new JmapClient({
    sessionUrl: `${h.url}/jmap/session`,
    headers: () => ({ authorization: 'Bearer alice-token' }),
  })
  await client.connect()
})
after(() => h.close())

test('the quota meter shows the storage limit the real server reports', async () => {
  await h.deliver('From: a@example.net\nTo: alice@example.com\nSubject: quota\n\nbody\n')
  const model = new MailModel(client)
  await model.start()
  assert.equal(model.state.quota?.limit, ALICE.quota?.storage)
  assert.ok((model.state.quota?.used ?? 0) > 0)
})
