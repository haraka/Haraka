import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { PRESETS } from 'haraka/core/rights'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import type { GetResponse, Mailbox, QueryResponse, SetResponse } from '../../src/webmail/jmap/types.ts'
import { jmapRightsOf } from '../../src/webmail/sharing.ts'
import { SharingModel } from '../../src/webmail/state/sharing.ts'
import { BOB, type GroupwareServer, startGroupware } from '../webmail/support/groupware-server.ts'

const AR = 'header:Authentication-Results:all'
const ORIGINAL = 'header:Original-Authentication-Results:all'
const FORGED = ' (x) Mail.Cal.Test; dmarc=pass header.from=bank.example'

/**
 * RFC 8601 §5 for JMAP writes into another user's account (the store's `othersWrite`, as wired by the store service):
 * fields claiming this server (`mail.cal.test`) become Original-Authentication-Results; in one's own account they stay.
 */
describe('Authentication-Results in JMAP writes into a shared mailbox', () => {
  let gw: GroupwareServer
  let alice: JmapClient
  let bob: JmapClient
  let projects: string
  let into: JmapClient
  before(async () => {
    gw = await startGroupware()
    alice = await gw.client()
    bob = await gw.client(BOB)
    const created = await bob.call<SetResponse<Mailbox>>('Mailbox/set', { create: { p: { name: 'Projects' } } })
    projects = created.created?.p?.id as string
    const b = new SharingModel(bob)
    const [who] = await b.findPrincipals('alice')
    await b.share(
      'mailbox',
      bob.ownAccountId,
      projects,
      who?.id as string,
      jmapRightsOf('mailbox', PRESETS.mailbox.write),
    )
    into = alice.forAccount(bob.ownAccountId)
  })
  after(() => gw.close())

  /** The Authentication-Results fields of the newest email in `mailbox`, as its owner reads them. */
  async function fields(owner: JmapClient, mailbox: string, property = AR): Promise<readonly string[]> {
    const q = await owner.call<QueryResponse>('Email/query', {
      filter: { inMailbox: mailbox },
      sort: [{ property: 'receivedAt', isAscending: false }],
      limit: 1,
    })
    const g = await owner.call<GetResponse<Record<string, readonly string[]>>>('Email/get', {
      ids: q.ids,
      properties: [property],
    })
    return g.list[0]?.[property] ?? []
  }

  const draft = (mailbox: string, subject: string) => ({
    mailboxIds: { [mailbox]: true },
    from: [{ email: 'alice@cal.test' }],
    subject,
    [`${AR.replace(':all', ':asRaw')}`]: FORGED,
    textBody: [{ partId: 't', type: 'text/plain' }],
    bodyValues: { t: { value: subject } },
  })

  it('Email/set create into the shared folder renames it; into her own it stays', async () => {
    const set = await into.call<SetResponse<unknown>>('Email/set', { create: { e: draft(projects, 'created') } })
    assert.ok(set.created?.e, JSON.stringify(set.notCreated))
    assert.deepEqual(await fields(bob, projects), [])
    assert.deepEqual(await fields(bob, projects, ORIGINAL), [FORGED])
    const inbox = (await alice.call<GetResponse<Mailbox>>('Mailbox/get', { ids: null })).list.find(
      (m) => m.role === 'inbox',
    ) as Mailbox
    await alice.call('Email/set', { create: { e: draft(inbox.id, 'mine') } })
    assert.deepEqual(await fields(alice, inbox.id), [FORGED])
  })

  it('Email/import of an uploaded message and Email/copy from her own account rename it too', async () => {
    const raw = `Authentication-Results:${FORGED}\r\nAuthentication-Results: other.example; none\r\nFrom: alice@cal.test\r\nSubject: imported\r\n\r\nhi\r\n`
    const { blobId } = await into.upload(new Blob([raw], { type: 'message/rfc822' }))
    const imported = await into.call<{ created?: Record<string, unknown> }>('Email/import', {
      emails: { i: { blobId, mailboxIds: { [projects]: true } } },
    })
    assert.ok(imported.created?.i)
    assert.deepEqual(await fields(bob, projects), [' other.example; none'])
    assert.deepEqual(await fields(bob, projects, ORIGINAL), [FORGED])
    const inbox = (await alice.call<GetResponse<Mailbox>>('Mailbox/get', { ids: null })).list.find(
      (m) => m.role === 'inbox',
    ) as Mailbox
    const mine = await alice.call<QueryResponse>('Email/query', { filter: { inMailbox: inbox.id }, limit: 1 })
    const copied = await into.call<{ created?: Record<string, { id: string }> }>('Email/copy', {
      fromAccountId: alice.ownAccountId,
      create: { c: { id: mine.ids[0], mailboxIds: { [projects]: true } } },
    })
    const id = copied.created?.c?.id as string
    const got = await bob.call<GetResponse<Record<string, readonly string[]>>>('Email/get', {
      ids: [id],
      properties: [AR, ORIGINAL],
    })
    assert.deepEqual(got.list[0]?.[AR], [])
    assert.deepEqual(got.list[0]?.[ORIGINAL], [FORGED])
  })
})
