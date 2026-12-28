import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { PRESETS } from 'haraka/core/rights'
import { waitFor } from '@haraka/testing'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import type { Email, GetResponse, Mailbox, SetResponse } from '../../src/webmail/jmap/types.ts'
import {
  jmapRightsOf,
  levelOfJmap,
  levelOfLetters,
  notificationText,
  principalLabel,
  SHARE_LEVELS,
  shareEntries,
} from '../../src/webmail/sharing.ts'
import { ComposeController } from '../../src/webmail/state/compose.ts'
import { ContactsModel } from '../../src/webmail/state/contacts.ts'
import { MailModel } from '../../src/webmail/state/mail.ts'
import { emptyGrant, ownerLabel, SharingModel } from '../../src/webmail/state/sharing.ts'
import { ALICE, startSuite } from './support/suite-server.ts'

const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }
const OPERATOR = { username: 'admin@suite.test', password: 'admin-dev-password' }

let stop: () => Promise<void>
let base: string
before(async () => {
  stop = await startSuite()
  base = process.env.WEBMAIL_SUITE_URL as string
})
after(() => stop?.())

const client = (who: { username: string; password: string }, fetchImpl?: typeof fetch) =>
  new JmapClient({
    sessionUrl: `${base}/.well-known/jmap`,
    headers: () => ({ authorization: `Basic ${Buffer.from(`${who.username}:${who.password}`).toString('base64')}` }),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })

async function admin(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const login = await fetch(`${base}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(OPERATOR),
  })
  const { access_token } = (await login.json()) as { access_token: string }
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  assert.ok(res.ok, `${method} ${path}: ${res.status} ${await res.clone().text()}`)
  return res.status === 204 ? {} : ((await res.json()) as Record<string, unknown>)
}

describe('an empty delegation', () => {
  it('has no rights and no send right', () => {
    assert.equal(emptyGrant({}, null), true)
    assert.equal(emptyGrant({ mailbox: undefined, calendar: '' }, null), true)
    assert.equal(emptyGrant({ mailbox: 'lrs' }, null), false)
    assert.equal(emptyGrant({}, 'as'), false)
  })
})

describe('sharing levels', () => {
  it('maps plain-word levels to JMAP rights and back, for every kind', () => {
    for (const kind of ['mailbox', 'calendar', 'addressbook', 'files'] as const)
      for (const l of SHARE_LEVELS[kind]) assert.equal(levelOfJmap(kind, jmapRightsOf(kind, l.rights)).id, l.id)
    assert.equal(levelOfJmap('mailbox', { mayReadItems: true, maySetKeywords: true }).id, 'custom')
    assert.equal(levelOfLetters('calendar', 'lrs01').label, 'Can view and respond to invitations')
    assert.equal(levelOfLetters('mailbox', undefined).id, 'none')
    assert.equal(levelOfLetters('mailbox', 'lw').id, 'custom')
    assert.deepEqual(
      shareEntries(
        'mailbox',
        { Pb: jmapRightsOf('mailbox', 'lrs'), anyone: jmapRightsOf('mailbox', 'lrswipkte') },
        new Map([['Pb', { id: 'Pb', type: 'individual', name: 'Bob', email: 'bob@x' }]]),
      ).map((e) => [e.label, e.level.id]),
      [
        ['Bob <bob@x>', 'read'],
        ['Everyone', 'write'],
      ],
    )
    const n = {
      id: 'n',
      created: '',
      changedBy: { name: '', email: 'a@x' },
      objectType: 'Calendar' as const,
      objectAccountId: 'A',
      objectId: 'c',
      oldRights: null,
      newRights: jmapRightsOf('calendar', '0'),
      name: 'Work',
    }
    assert.equal(notificationText(n), 'a@x shared the calendar Work with you (Can view free/busy only)')
    assert.equal(
      notificationText({ ...n, oldRights: n.newRights, newRights: jmapRightsOf('calendar', 'lrs0') }),
      'a@x changed your access to the calendar Work (Can view)',
    )
    assert.equal(
      notificationText({ ...n, changedBy: { name: '', email: null }, oldRights: n.newRights, newRights: null }),
      'Someone stopped sharing the calendar Work with you',
    )
    assert.equal(
      notificationText({
        ...n,
        objectType: 'AddressBook',
        changedBy: { name: 'Ann', email: 'a@x' },
        newRights: jmapRightsOf('addressbook', 'lr'),
      }),
      'Ann shared the address book Work with you (Can view)',
    )
    assert.equal(
      notificationText({
        ...n,
        objectType: 'FileNode',
        name: 'Plans',
        changedBy: { name: 'Ann', email: 'a@x' },
        newRights: jmapRightsOf('files', PRESETS.files.write),
      }),
      'Ann shared the folder Plans with you (Can edit)',
    )
    assert.equal(levelOfJmap('files', { mayRead: true, mayShare: true }).id, 'custom')
    assert.equal(principalLabel({ id: 'p', type: 'individual', name: 'a@x', email: 'a@x' }, 'p'), 'a@x')
    assert.equal(principalLabel({ id: 'p', type: 'group', name: 'Team', email: null }, 'p'), 'Team')
    assert.equal(principalLabel({ id: 'p', type: 'group', name: '', email: null }, 'p'), 'p')
    assert.equal(principalLabel(undefined, 'Pzz'), 'Pzz')
    assert.equal(levelOfJmap('calendar', jmapRightsOf('calendar', PRESETS.calendar.manage)).id, 'manage')
  })
})

describe('sharing against the suite server', () => {
  it('alice shares a folder and a calendar with bob read-only; bob sees them, cannot write, is notified', async () => {
    const a = new SharingModel(client(ALICE))
    const aliceMail = new MailModel(a.client)
    await aliceMail.start()
    assert.ok(a.available)
    const created = await a.client.call<SetResponse<Mailbox>>('Mailbox/set', { create: { p: { name: 'Projects' } } })
    const projects = created.created?.p?.id as string
    const [bob] = await a.findPrincipals('bob')
    assert.equal(bob?.email, BOB.username)
    assert.equal((await a.findPrincipals('alice')).length, 0, 'never the user itself')
    await a.share(
      'mailbox',
      a.client.ownAccountId,
      projects,
      bob?.id as string,
      jmapRightsOf('mailbox', SHARE_LEVELS.mailbox[0]?.rights as string),
    )
    const shareWith = await a.shareWith('mailbox', a.client.ownAccountId, projects)
    assert.deepEqual(
      shareEntries('mailbox', shareWith, new Map((await a.principals([bob?.id as string])).map((p) => [p.id, p]))).map(
        (e) => e.level.label,
      ),
      ['Can view'],
    )
    const calendars = await a.client.call<GetResponse<{ id: string; name: string }>>('Calendar/get', { ids: null })
    const cal = calendars.list[0] as { id: string; name: string }
    await a.share('calendar', a.client.ownAccountId, cal.id, bob?.id as string, jmapRightsOf('calendar', 'lrs0'))

    const b = new SharingModel(client(BOB))
    await b.load()
    assert.deepEqual(await b.principals([]), [])
    const offered = await b.findPrincipals('')
    assert.ok(offered.some((p) => p.email === ALICE.username))
    assert.ok(!offered.some((p) => p.id === 'anyone'), 'users may not share with everyone by default (SH6)')
    await assert.rejects(a.shareWith('mailbox', a.client.ownAccountId, 'no-such-mailbox'), /no longer exists/)
    const shared = b.state.accounts.find((x) => x.name === ALICE.username)
    assert.ok(shared, JSON.stringify(b.state.accounts.map((x) => x.name)))
    assert.equal(shared.inSession, true, 'a direct grant subscribes (SH25)')
    assert.equal(ownerLabel(shared), shared.owner?.name || ALICE.username)
    const box = shared.mailboxes.find((m) => m.id === projects)
    assert.equal(box?.myRights?.mayReadItems, true)
    assert.equal(box?.myRights?.mayAddItems, false)
    assert.equal(box?.myRights?.mayShare, false)
    assert.ok(shared.calendars.some((c) => c.id === cal.id && c.myRights?.mayReadItems && !c.myRights.mayWriteAll))
    // bob cannot write into it, nor share it
    await assert.rejects(
      b.share('mailbox', shared.accountId, projects, bob?.id as string, jmapRightsOf('mailbox', 'lrsw')),
    )
    const texts = b.state.notifications.map(notificationText)
    assert.ok(
      texts.some((t) => /shared the folder Projects with you \(Can view\)/.test(t)),
      texts.join('\n'),
    )
    assert.ok(
      texts.some((t) => /shared the calendar .* with you \(Can view\)/.test(t)),
      texts.join('\n'),
    )
    await b.dismiss(b.state.notifications.map((n) => n.id))
    assert.deepEqual(b.state.notifications, [])
    assert.deepEqual(await b.loadNotifications(), [])

    // a MailModel on alice's account shows the folder to bob
    const inAlice = new MailModel(b.client.forAccount(shared.accountId))
    await inAlice.start()
    assert.ok(inAlice.state.mailboxes.some((m) => m.id === projects))

    // unsubscribing keeps the account reachable through Principal/get (RFC 9670 §1.4)
    await b.setSubscribed('mailbox', shared.accountId, projects, false)
    await b.setSubscribed('calendar', shared.accountId, cal.id, false)
    const after = b.account(shared.accountId)
    assert.equal(after?.inSession, false)
    assert.equal(after?.mailboxes.find((m) => m.id === projects)?.isSubscribed, false)
    await b.setSubscribed('mailbox', shared.accountId, projects, true)
    assert.equal(b.account(shared.accountId)?.inSession, true)

    // a change in an account bob cannot see changes nothing
    const before = b.state
    await b.applyChange({ '@type': 'StateChange', changed: { elsewhere: { Mailbox: 'x' } } })
    assert.equal(b.state, before)
    // alice removes the folder share
    await a.share('mailbox', a.client.ownAccountId, projects, bob?.id as string, null)
    assert.equal(
      await a.shareWith('mailbox', a.client.ownAccountId, projects).then((s) => Object.keys(s ?? {}).length),
      0,
    )
    await b.applyChange({ '@type': 'StateChange', changed: { [shared.accountId]: { Mailbox: 'x' } } })
    assert.equal(
      b.account(shared.accountId)?.mailboxes.some((m) => m.id === projects),
      false,
    )

    // mail moving in a shared account costs that account's lists, not the whole directory and the notifications
    const methods: string[] = []
    const counted = new SharingModel(
      client(BOB, async (url, init) => {
        if (typeof init?.body === 'string')
          for (const [name] of (JSON.parse(init.body) as { methodCalls: [string][] }).methodCalls) methods.push(name)
        return fetch(url, init)
      }),
    )
    await counted.load()
    methods.length = 0
    await counted.applyChange({ '@type': 'StateChange', changed: { [shared.accountId]: { Email: 'y' } } })
    assert.deepEqual(methods.toSorted(), ['AddressBook/get', 'Calendar/get', 'Mailbox/get'])
    const ids = (a: ReturnType<SharingModel['account']>) => [
      a?.mailboxes.map((m) => m.id),
      a?.calendars.map((c) => c.id),
    ]
    assert.deepEqual(ids(counted.account(shared.accountId)), ids(b.account(shared.accountId)))
    methods.length = 0
    await counted.applyChange({
      '@type': 'StateChange',
      changed: { [counted.client.ownAccountId]: { ShareNotification: 'z' } },
    })
    assert.ok(methods.includes('Principal/get'), methods.join())
  })

  it('alice delegates to bob; bob sends on her behalf from the From picker', async () => {
    const a = new SharingModel(client(ALICE))
    await a.client.connect()
    const [bob] = await a.findPrincipals(BOB.username)
    await a.setDelegation(bob?.id as string, { mailbox: 'lrs', calendar: 'lrswite012' }, 'on-behalf')
    const d = (await a.delegations()).find((x) => x.principalId === bob?.id)
    assert.deepEqual([d?.rights, d?.send], [{ mailbox: 'lrs', calendar: 'lrswite012' }, 'on-behalf'])
    await a.setDelegation(bob?.id as string, { mailbox: 'lrs', calendar: 'lrswite012', addressbook: 'lr' }, 'on-behalf')
    assert.equal((await a.delegations()).find((x) => x.principalId === bob?.id)?.rights.addressbook, 'lr')
    // bob's contacts: "All contacts" leaves out the read-only directory; alice's books are all read-only to him
    const bobContacts = new ContactsModel(client(BOB))
    await bobContacts.start()
    const directory = bobContacts.state.books.find((x) => x.myRights?.mayWrite === false)
    assert.equal(directory?.name, 'Directory')
    assert.deepEqual(bobContacts.state.cards, [], 'bob has no cards of his own')
    await bobContacts.show({ bookId: directory?.id as string, search: 'alice' })
    assert.ok(bobContacts.state.cards.length >= 1)
    const sharedBooks = new ContactsModel(bobContacts.client.forAccount(a.client.ownAccountId))
    await sharedBooks.start()
    assert.ok(sharedBooks.state.books.length > 0)
    assert.ok(sharedBooks.state.books.every((x) => x.myRights?.mayWrite === false))

    const bobMail = new MailModel(client(BOB))
    await bobMail.start()
    const onBehalf = bobMail.state.identities.find((i) => i.email === ALICE.username)
    assert.ok(onBehalf?.accountId, JSON.stringify(bobMail.state.identities))
    const c = new ComposeController(
      bobMail,
      {
        identityId: onBehalf.id,
        to: ALICE.username,
        cc: '',
        bcc: '',
        subject: 'For Alice',
        body: 'hi',
        attachments: [],
        inReplyTo: null,
        references: null,
        replyOf: null,
      },
      { undoSendMs: 0, autosaveMs: 60_000 },
    )
    assert.equal(await c.send(), true, c.state.error ?? '')
    // delivered to alice herself: From her, Sender bob (RFC 5322 §3.6.2)
    const got = await waitFor(
      async () => {
        const q = await a.client.call<{ ids: string[] }>('Email/query', { filter: { subject: 'For Alice' } })
        if (q.ids.length === 0) return undefined
        return (await a.client.call<GetResponse<Email>>('Email/get', { ids: q.ids, properties: ['from', 'sender'] }))
          .list
      },
      "the delivered message in alice's mailbox",
      { intervalMs: 50 },
    )
    assert.deepEqual(
      got.map((e) => [e.from?.[0]?.email, e.sender?.[0]?.email]),
      [[ALICE.username, BOB.username]],
    )

    // removing every right and the send right removes the delegation; bob loses the identity
    await a.setDelegation(bob?.id as string, {}, null)
    assert.equal(
      (await a.delegations()).some((x) => x.principalId === bob?.id),
      false,
    )
    await a.setDelegation(bob?.id as string, {}, null)
    const again = new MailModel(client(BOB))
    await again.start()
    assert.equal(
      again.state.identities.some((i) => i.email === ALICE.username),
      false,
    )
  })

  it('support@ is a shared account both alice and bob use through a group', async () => {
    const team = await admin('POST', '/directory/principals', {
      kind: 'group',
      name: 'team@suite.test',
      emails: ['team@suite.test'],
    })
    const ids: string[] = []
    for (const u of [ALICE.username, BOB.username])
      ids.push(
        ((await admin('GET', `/directory/principals?search=${encodeURIComponent(u)}`)).items as { id: string }[])[0]
          ?.id as string,
      )
    await admin('PATCH', `/directory/principals/${team.id}`, { members: ids })
    const support = await admin('POST', '/directory/principals', {
      kind: 'shared',
      name: 'support@suite.test',
      emails: ['support@suite.test'],
    })
    await admin('PUT', `/accounts/${support.account}/shares/team@suite.test`, {
      rights: { mailbox: 'lrswipkte' },
      send: 'as',
    })
    for (const who of [ALICE, BOB]) {
      const m = new SharingModel(client(who))
      await m.load()
      const acct = m.account(support.account as string)
      assert.ok(acct, `${who.username} sees support@`)
      assert.equal(acct.inSession, false, 'group grants start unsubscribed (SH25)')
      const inbox = acct.mailboxes.find((x) => x.role === 'inbox')
      assert.equal(inbox?.myRights?.mayAddItems, true)
      await m.setSubscribed('mailbox', acct.accountId, inbox?.id as string, true)
      assert.equal(m.account(acct.accountId)?.inSession, true)
      const mail = new MailModel(m.client)
      await mail.start()
      assert.ok(mail.state.identities.some((i) => i.email === 'support@suite.test' && i.accountId === acct.accountId))
    }
  })
})

describe('files sharing against the suite server', () => {
  it("a shared folder is a root in bob's Shared with me; its ancestors are not; hiding and showing it", async () => {
    const a = new SharingModel(client(ALICE))
    const mkdir = async (parentId: string | null, name: string): Promise<string> => {
      const r = await a.client.call<SetResponse<{ id: string }>>('FileNode/set', {
        create: { d: { '@type': 'Directory', parentId, name } },
      })
      return String(r.created?.d?.id)
    }
    const top = await mkdir(null, `Top ${Date.now()}`)
    const middle = await mkdir(top, 'Middle')
    const leaf = await mkdir(middle, 'Leaf')
    const [bob] = await a.findPrincipals('bob')
    await a.share('files', a.client.ownAccountId, leaf, bob?.id as string, jmapRightsOf('files', PRESETS.files.read))
    const levels = await a.shareWith('files', a.client.ownAccountId, leaf)
    assert.deepEqual(
      shareEntries('files', levels, new Map([[bob?.id as string, bob as NonNullable<typeof bob>]])).map(
        (e) => e.level.label,
      ),
      ['Can view'],
    )

    assert.deepEqual(
      await a.shareWith('files', a.client.ownAccountId, middle),
      {},
      'nobody has access: empty, not hidden',
    )
    const b = new SharingModel(client(BOB))
    await b.load()
    const shared = b.state.accounts.find((x) => x.name === ALICE.username)
    assert.ok(shared)
    assert.equal(await b.shareWith('files', shared.accountId, leaf), null, 'a reader may not see who has access')
    assert.deepEqual(
      shared.files.map((f) => f.name),
      ['Leaf'],
      'only the folder shared is a root, not the folders on the way to it',
    )
    assert.equal(shared.files[0]?.myRights?.mayRead, true)
    assert.equal(shared.files[0]?.myRights?.mayAddChildren, false)
    await assert.rejects(
      b.share('files', shared.accountId, leaf, bob?.id as string, jmapRightsOf('files', PRESETS.files.read)),
      /./,
      'a reader cannot share',
    )
    // a push naming FileNode reloads the roots; one that names only mail does not look at files
    const second = await mkdir(top, 'Second')
    await a.share('files', a.client.ownAccountId, second, bob?.id as string, jmapRightsOf('files', PRESETS.files.read))
    await b.applyChange({ '@type': 'StateChange', changed: { [shared.accountId]: { Email: 'z' } } })
    assert.deepEqual(
      b.account(shared.accountId)?.files.map((f) => f.name),
      ['Leaf'],
    )
    await b.applyChange({ '@type': 'StateChange', changed: { [shared.accountId]: { FileNode: 'z' } } })
    assert.deepEqual(
      b.account(shared.accountId)?.files.map((f) => f.name),
      ['Leaf', 'Second'],
    )
    await b.setSubscribed('files', shared.accountId, leaf, false)
    assert.equal(b.account(shared.accountId)?.files.find((f) => f.id === leaf)?.isSubscribed, false)
    await b.setSubscribed('files', shared.accountId, leaf, true)
    assert.equal(b.account(shared.accountId)?.files.find((f) => f.id === leaf)?.isSubscribed, true)
  })
})
