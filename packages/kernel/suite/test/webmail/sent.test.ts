import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { emptyDraft } from '../../src/webmail/compose.ts'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import type { Email, GetResponse, Id, SetResponse } from '../../src/webmail/jmap/types.ts'
import { ComposeController } from '../../src/webmail/state/compose.ts'
import { MailModel } from '../../src/webmail/state/mail.ts'
import { BOB, type GroupwareServer, startGroupware } from './support/groupware-server.ts'

// The real server; its accounts get the store's default mailboxes, as a quickstart account does.
describe('sending files the message in Sent', () => {
  let server: GroupwareServer
  before(async () => {
    server = await startGroupware()
  })
  after(() => server.close())

  const send = async (m: MailModel, subject: string, announceSent = true) => {
    const c = new ComposeController(
      m,
      { ...emptyDraft(), to: 'bob@cal.test', subject, body: 'hi' },
      { undoSendMs: 0, announceSent },
    )
    assert.equal(await c.send(), true, c.state.error ?? '')
    return c.state.savedId as Id
  }
  const placed = async (client: JmapClient, id: Id) => {
    const res = await client.call<GetResponse<Email>>('Email/get', {
      ids: [id],
      properties: ['mailboxIds', 'keywords'],
    })
    const email = res.list[0] as Email
    return { mailboxIds: Object.keys(email.mailboxIds), draft: email.keywords.$draft === true }
  }
  const destroy = async (client: JmapClient, ids: Id[]) => {
    const res = await client.call<SetResponse<unknown>>('Mailbox/set', { destroy: ids, onDestroyRemoveEmails: true })
    assert.deepEqual(res.destroyed, ids, JSON.stringify(res.notDestroyed))
  }

  test('from a new account', async () => {
    const client = await server.client()
    const m = new MailModel(client)
    await m.start()
    const id = await send(m, 'first')
    assert.deepEqual(await placed(client, id), { mailboxIds: [m.mailbox('sent')?.id], draft: false })
    assert.equal(m.state.toast?.message, 'Message sent')
  })

  test('after an IMAP client deleted Sent and Drafts, both come back with their roles', async () => {
    const client = await server.client()
    const m = new MailModel(client)
    await m.start()
    await destroy(client, [m.mailbox('sent')?.id as Id, m.mailbox('drafts')?.id as Id])
    await m.loadMailboxes()
    const id = await send(m, 'second')
    const sent = m.mailbox('sent')
    assert.equal(sent?.name, 'Sent')
    assert.equal(m.mailbox('drafts')?.name, 'Drafts')
    assert.deepEqual(await placed(client, id), { mailboxIds: [sent?.id], draft: false })
  })

  test('a message the server could not file in Sent is reported', async () => {
    const client = await server.client(BOB)
    const m = new MailModel(client)
    await m.start()
    // deleted behind the open webmail's back: its Sent id is stale
    await destroy(client, [m.mailbox('sent')?.id as Id])
    const id = await send(m, 'third')
    assert.equal((await placed(client, id)).draft, false)
    assert.equal(m.state.toast?.error, true)
    assert.match(m.state.toast?.message ?? '', /^Message sent, but it was not filed in Sent/)
  })

  test('a message the server could not file is reported even when the owner of the send announces the rest', async () => {
    const client = await server.client(BOB)
    const m = new MailModel(client)
    await m.start()
    await destroy(client, [(await m.roleMailbox('sent')).id])
    await send(m, 'fourth', false)
    assert.equal(m.state.toast?.error, true)
    assert.match(m.state.toast?.message ?? '', /^Message sent, but it was not filed in Sent/)
  })
})
