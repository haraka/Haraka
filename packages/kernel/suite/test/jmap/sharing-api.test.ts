import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import type { Principal } from '#auth'
import type { AccountId, MailboxId } from 'haraka/core'
import type { SharingService } from '#store'
import { jmapPrincipalId } from '../../src/jmap/index.ts'
import { WEBMAIL_CAPABILITY } from '../../src/jmap/webmail.ts'
import { USING } from './support.ts'
import { CAST, type Json, type MatrixWorld, matrixWorld, person, T1 } from './matrix/world.ts'

const MAIL_SHARE = 'urn:ietf:params:jmap:mail:share'
const PRINCIPALS = 'urn:ietf:params:jmap:principals'
const OWNER = 'urn:ietf:params:jmap:principals:owner'
const pid = (p: Principal) => jmapPrincipalId(p.id)

/** The first response, failing loudly on an error. */
const one = (res: Json[]): Json => {
  if (res[0]?.[0] === 'error') throw new Error(JSON.stringify(res[0]))
  return res[0][1]
}

/** Reads server-sent events from a fetch body. */
function events(res: Response) {
  const got: Json[] = []
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  let buf = ''
  let opened = () => {}
  const ready = new Promise<void>((r) => {
    opened = r
  })
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }))
      if (done) return
      buf += new TextDecoder().decode(value)
      for (let at = buf.indexOf('\n\n'); at >= 0; at = buf.indexOf('\n\n')) {
        const block = buf.slice(0, at)
        buf = buf.slice(at + 2)
        opened()
        const data = /^data: (.*)$/m.exec(block)?.[1]
        if (/^event: state$/m.test(block) && data) got.push(JSON.parse(data).changed)
      }
    }
  })()
  return { got, ready, cancel: () => reader.cancel() }
}

describe('JMAP sharing surface (RFC 9670, mail sharing, Delegation)', () => {
  let w: MatrixWorld
  let n = 0
  const bob = CAST.bob
  before(async () => {
    w = await matrixWorld()
  })
  after(() => w.close())

  /** A new owner with a mailbox `Shared` holding one message. */
  async function owner() {
    const o = w.directory.add(person(`s${++n}`, T1))
    const account = o.account as AccountId
    const view = await w.sharing.openMail(await w.sharing.actor(o.id), account)
    const mb = await view.createMailbox('Shared', {}, { protocol: 'imap', session: null })
    const writer = view.blobWriter()
    await writer.write(Buffer.from(`From: carol@t1.example\r\nSubject: hi\r\nMessage-ID: <${o.id}@x>\r\n\r\nbody\r\n`))
    await view.append(mb.id, [{ blob: await writer.commit(), flags: [], internalDate: Date.now() }], {
      protocol: 'deliver',
      session: null,
    })
    await view.close()
    return { o, account, mailbox: mb.id as MailboxId }
  }
  const share = (
    who: Principal,
    account: AccountId,
    mailbox: string,
    rights: Record<string, boolean> | null,
    to = bob,
  ) =>
    w.call(who, [
      ['Mailbox/set', { accountId: account, update: { [mailbox]: { [`shareWith/${pid(to)}`]: rights } } }, 's'],
    ])
  const session = async (who: Principal) => (await (await w.fetch(who, '/jmap/session')).json()) as Json

  it('lists a directly shared account in the session: not personal, read-only, its capabilities and owner', async () => {
    const { o, account, mailbox } = await owner()
    const before = await session(bob)
    assert.equal(before.accounts[account], undefined)
    assert.equal(one(await share(o, account, mailbox, { mayReadItems: true, maySetSeen: true })).updated[mailbox], null)
    const s = await session(bob)
    assert.notEqual(s.state, before.state)
    const a = s.accounts[account]
    assert.equal(a.name, o.emails[0])
    assert.equal(a.isPersonal, false)
    assert.equal(a.isReadOnly, true)
    const caps = Object.keys(a.accountCapabilities)
    assert.ok(caps.includes('urn:ietf:params:jmap:mail') && caps.includes(MAIL_SHARE))
    for (const never of [
      'urn:ietf:params:jmap:vacationresponse',
      'urn:ietf:params:jmap:sieve',
      'urn:ietf:params:jmap:submission',
    ])
      assert.ok(!caps.includes(never), never)
    assert.deepEqual(a.accountCapabilities[OWNER], { accountIdForPrincipal: bob.account, principalId: pid(o) })
    assert.equal(a.accountCapabilities['urn:ietf:params:jmap:mail'].mayCreateTopLevelMailbox, false)
    const mine = s.accounts[bob.account as string]
    assert.equal(mine.isPersonal, true)
    assert.deepEqual(mine.accountCapabilities[PRINCIPALS], { currentUserPrincipalId: pid(bob) })
    // the sharee sees the mailbox with its own rights and no shareWith; the owner sees bob in shareWith
    const got = one(await w.call(bob, [['Mailbox/get', { accountId: account, ids: [mailbox] }, 'g']]))
    assert.equal(got.list[0].myRights.mayReadItems, true)
    assert.equal(got.list[0].myRights.mayShare, false)
    assert.equal(got.list[0].shareWith, null)
    const theirs = one(await w.call(o, [['Mailbox/get', { accountId: account, ids: [mailbox] }, 'g']]))
    assert.deepEqual(Object.keys(theirs.list[0].shareWith), [pid(bob)])
  })

  it('keeps the webmail settings, and so the label definitions, with each person: a sharee cannot read or write the owner’s', async () => {
    const { o, account, mailbox } = await owner()
    one(await share(o, account, mailbox, { mayReadItems: true }))
    const using = [...USING, WEBMAIL_CAPABILITY]
    const caps = Object.keys((await session(bob)).accounts[account].accountCapabilities)
    assert.ok(!caps.includes(WEBMAIL_CAPABILITY))
    const label = { name: 'Work', color: 'red', icon: 'tag' }
    one(
      await w.call(
        o,
        [['WebmailSettings/set', { accountId: account, update: { singleton: { 'labels/work': label } } }, 's']],
        using,
      ),
    )
    const [got] = await w.call(bob, [['WebmailSettings/get', { accountId: account, ids: null }, 'g']], using)
    assert.equal(got?.[0], 'error')
    assert.equal(got?.[1].type, 'accountNotSupportedByMethod')
    const [set] = await w.call(
      bob,
      [['WebmailSettings/set', { accountId: account, update: { singleton: { 'labels/x': label } } }, 's']],
      using,
    )
    assert.equal(set?.[0], 'error')
    const own = one(await w.call(o, [['WebmailSettings/get', { accountId: account, ids: null }, 'g']], using))
    assert.deepEqual(own.list[0].labels, { work: label })
  })

  it('keeps a group share out of the session until subscribed; Principal/get finds the account', async () => {
    const { o, account, mailbox } = await owner()
    one(await share(o, account, mailbox, { mayReadItems: true }, CAST.team))
    assert.equal((await session(bob)).accounts[account], undefined)
    const p = one(await w.call(bob, [['Principal/get', { accountId: bob.account, ids: [pid(o)] }, 'p']])).list[0]
    assert.equal(p.type, 'individual')
    assert.equal(p.email, o.emails[0])
    assert.equal(p.accounts[account].isPersonal, false)
    // the account answers though it is not in the session (RFC 9670 §1.4); subscribing puts it there
    const r = one(
      await w.call(bob, [['Mailbox/set', { accountId: account, update: { [mailbox]: { isSubscribed: true } } }, 's']]),
    )
    assert.equal(r.updated[mailbox], null)
    assert.ok((await session(bob)).accounts[account])
  })

  it('answers Principal/get, /query, /changes and /set (RFC 9670 §2)', async () => {
    const { o } = await owner()
    const res = await w.call(bob, [
      [
        'Principal/get',
        { accountId: bob.account, ids: [pid(o), pid(CAST.dave), 'anyone', 'nonsense', pid(CAST.team)] },
        'g',
      ],
      ['Principal/query', { accountId: bob.account, filter: { email: o.emails[0] } }, 'q'],
      [
        'Principal/query',
        {
          accountId: bob.account,
          filter: {
            operator: 'AND',
            conditions: [{ type: 'group' }, { operator: 'NOT', conditions: [{ name: 'Every' }] }],
          },
          sort: [{ property: 'name', isAscending: false }],
          calculateTotal: true,
        },
        'g2',
      ],
      ['Principal/query', { accountId: bob.account, filter: { text: 'carol' }, sort: [{ property: 'email' }] }, 't'],
      ['Principal/query', { accountId: bob.account, filter: { operator: 'XOR', conditions: [] } }, 'e1'],
      ['Principal/query', { accountId: bob.account, filter: { colour: 'red' } }, 'e2'],
      ['Principal/query', { accountId: bob.account, sort: [{ property: 'id' }] }, 'e3'],
      ['Principal/query', { accountId: bob.account, filter: 'x' }, 'e4'],
      ['Principal/changes', { accountId: bob.account, sinceState: '0' }, 'c'],
      ['Principal/queryChanges', { accountId: bob.account, sinceQueryState: '0' }, 'qc'],
      [
        'Principal/set',
        { accountId: bob.account, create: { x: {} }, update: { [pid(bob)]: { name: 'B' } }, destroy: [pid(o)] },
        's',
      ],
      ['Principal/get', { accountId: bob.account }, 'all'],
      ['Principal/query', { accountId: bob.account, filter: { accountIds: [bob.account], timeZone: 'Etc/UTC' } }, 'a'],
    ])
    const byId = Object.fromEntries(res.map((r) => [r[2], r]))
    const g = byId.g[1]
    assert.deepEqual(g.notFound, [pid(CAST.dave), 'nonsense'])
    assert.deepEqual(
      g.list.map((p: Json) => [p.id, p.type]),
      [
        [pid(o), 'individual'],
        ['anyone', 'group'],
        [pid(CAST.team), 'group'],
      ],
    )
    assert.equal(g.list[1].capabilities[MAIL_SHARE].mayShareWith, true)
    assert.equal(g.list[0].capabilities['urn:ietf:params:jmap:calendars'].calendarAddress, `mailto:${o.emails[0]}`)
    assert.deepEqual(byId.q[1].ids, [pid(o)])
    assert.deepEqual(byId.g2[1].ids, [pid(CAST.team), pid(CAST.staff)])
    assert.equal(byId.g2[1].total, 2)
    assert.deepEqual(byId.t[1].ids, [pid(CAST.carol)])
    for (const e of ['e1', 'e2']) assert.equal(byId[e][1].type, 'unsupportedFilter')
    assert.equal(byId.e3[1].type, 'unsupportedSort')
    assert.equal(byId.e4[1].type, 'invalidArguments')
    for (const c of ['c', 'qc']) assert.equal(byId[c][1].type, 'cannotCalculateChanges')
    const s = byId.s[1]
    assert.equal(s.notCreated.x.type, 'forbidden')
    assert.equal(s.notUpdated[pid(bob)].type, 'forbidden')
    assert.equal(s.notDestroyed[pid(o)].type, 'forbidden')
    assert.ok(byId.all[1].list.some((p: Json) => p.id === pid(o)))
    assert.deepEqual(byId.a[1].ids, [])
    // Principals live in the user's own account
    const other = await w.call(bob, [['Principal/get', { accountId: CAST.carol.account, ids: [] }, 'x']])
    assert.equal(other[0][1].type, 'accountNotFound')
  })

  it('writes a ShareNotification for a direct grant and its revocation, and lets the user dismiss it (RFC 9670 §3)', async () => {
    const { o, account, mailbox } = await owner()
    const start = one(await w.call(bob, [['ShareNotification/get', { accountId: bob.account }, 'g']]))
    one(await share(o, account, mailbox, { mayReadItems: true }))
    one(await share(o, account, mailbox, null))
    const res = await w.call(bob, [
      ['ShareNotification/changes', { accountId: bob.account, sinceState: start.state }, 'c'],
      [
        'ShareNotification/query',
        {
          accountId: bob.account,
          filter: { objectAccountId: account, objectType: 'Mailbox' },
          sort: [{ property: 'created', isAscending: false }],
        },
        'q',
      ],
      [
        'ShareNotification/get',
        { accountId: bob.account, '#ids': { resultOf: 'q', name: 'ShareNotification/query', path: '/ids' } },
        'g',
      ],
      [
        'ShareNotification/query',
        { accountId: bob.account, filter: { after: '2999-01-01T00:00:00Z', before: null } },
        'none',
      ],
      ['ShareNotification/query', { accountId: bob.account, filter: { mine: true } }, 'e1'],
      ['ShareNotification/query', { accountId: bob.account, sort: [{ property: 'name' }] }, 'e2'],
      ['ShareNotification/queryChanges', { accountId: bob.account, sinceQueryState: '0' }, 'e3'],
    ])
    const byId = Object.fromEntries(res.map((r) => [r[2], r]))
    assert.equal(byId.c[1].created.length, 2)
    // both events can fall in one millisecond, where the id breaks the tie
    const list = byId.g[1].list as Json[]
    assert.ok(list[0].created >= list[1].created)
    const granted = list.find((n) => n.newRights !== null)
    const revoked = list.find((n) => n.newRights === null)
    assert.deepEqual(granted.changedBy, { name: o.displayName, email: o.emails[0], principalId: pid(o) })
    assert.equal(granted.objectId, mailbox)
    assert.equal(granted.oldRights, null)
    assert.equal(granted.newRights.mayReadItems, true)
    assert.equal(revoked.newRights, null)
    assert.equal(revoked.oldRights.mayReadItems, true)
    assert.deepEqual(byId.none[1].ids, [])
    assert.equal(byId.e1[1].type, 'unsupportedFilter')
    assert.equal(byId.e2[1].type, 'unsupportedSort')
    assert.equal(byId.e3[1].type, 'cannotCalculateChanges')
    const set = one(
      await w.call(bob, [
        [
          'ShareNotification/set',
          {
            accountId: bob.account,
            create: { x: {} },
            update: { [granted.id]: { name: 'x' } },
            destroy: [granted.id, 'nope'],
          },
          's',
        ],
      ]),
    )
    assert.equal(set.notCreated.x.type, 'forbidden')
    assert.equal(set.notUpdated[granted.id].type, 'forbidden')
    assert.equal(set.notDestroyed.nope.type, 'notFound')
    assert.deepEqual(set.destroyed, [granted.id])
    const after = one(
      await w.call(bob, [['ShareNotification/changes', { accountId: bob.account, sinceState: set.oldState }, 'c']]),
    )
    assert.deepEqual(after.destroyed, [granted.id])
    // a group grant writes none
    const { o: o2, account: a2, mailbox: m2 } = await owner()
    one(await share(o2, a2, m2, { mayReadItems: true }, CAST.team))
    const later = one(
      await w.call(bob, [
        ['ShareNotification/query', { accountId: bob.account, filter: { objectAccountId: a2 } }, 'q'],
      ]),
    )
    assert.deepEqual(later.ids, [])
  })

  it('manages account shares with Delegation/get and /set; a send right makes identities and submission', async () => {
    const { o, account } = await owner()
    const D = 'https://harakamail.com/jmap/delegation'
    const set = one(
      await w.call(o, [
        [
          'Delegation/set',
          {
            accountId: account,
            create: {
              b: { principalId: pid(bob), rights: { mailbox: 'lrs', calendar: 'lrs0' }, send: 'on-behalf' },
              bad: { principalId: pid(CAST.carol), rights: { mailbox: 'q' }, send: 'sometimes' },
              nobody: { principalId: 'nope' },
              foreign: { principalId: pid(CAST.dave), rights: { mailbox: 'lr' } },
            },
          },
          's',
        ],
      ]),
    )
    assert.deepEqual(set.created.b, { id: pid(bob) })
    assert.deepEqual(set.notCreated.bad.properties.toSorted(), ['rights/mailbox', 'send'])
    assert.equal(set.notCreated.nobody.type, 'invalidProperties')
    assert.equal(set.notCreated.foreign.type, 'forbidden')
    const got = one(await w.call(o, [['Delegation/get', { accountId: account }, 'g']]))
    assert.deepEqual(got.list, [
      { id: pid(bob), principalId: pid(bob), rights: { mailbox: 'lrs', calendar: 'lrs0' }, send: 'on-behalf' },
    ])
    assert.equal(got.state, set.newState)
    const s = await session(bob)
    assert.ok('urn:ietf:params:jmap:submission' in s.accounts[account].accountCapabilities)
    assert.ok(D in s.capabilities)
    // the owner's identities in its account, read-only for the delegate
    const ids = await w.call(bob, [
      ['Identity/get', { accountId: account }, 'i'],
      ['Identity/set', { accountId: account, create: { x: { email: o.emails[0] } } }, 's'],
    ])
    assert.deepEqual(
      ids[0][1].list.map((i: Json) => [i.email, i.mayDelete]),
      [[o.emails[0], false]],
    )
    assert.equal(ids[1][1].notCreated.x.type, 'forbidden')
    const ch = await w.call(bob, [
      ['Identity/changes', { accountId: account, sinceState: ids[0][1].state }, 'c'],
      ['Identity/changes', { accountId: account, sinceState: 'old' }, 'd'],
    ])
    assert.deepEqual(ch[0][1].created, [])
    assert.equal(ch[1][1].type, 'cannotCalculateChanges')
    // the delegate may not manage the owner's shares; the owner changes and removes them
    const theirs = await w.call(bob, [['Delegation/get', { accountId: account }, 'g']])
    assert.equal(theirs[0][1].type, 'accountNotSupportedByMethod')
    const again = one(
      await w.call(o, [
        [
          'Delegation/set',
          {
            accountId: account,
            ifInState: got.state,
            create: { dup: { principalId: pid(bob) } },
            update: { [pid(bob)]: { send: null, 'rights/mailbox': 'lrswi' }, nope: {} },
          },
          's',
        ],
        ['Delegation/set', { accountId: account, update: { [pid(bob)]: { principalId: pid(CAST.carol) } } }, 'p'],
        ['Delegation/set', { accountId: account, ifInState: 'stale' }, 'st'],
      ]),
    )
    assert.equal(again.notCreated.dup.type, 'alreadyExists')
    assert.equal(again.updated[pid(bob)], null)
    assert.equal(again.notUpdated.nope.type, 'notFound')
    const after = one(await w.call(o, [['Delegation/get', { accountId: account, ids: [pid(bob), 'nope'] }, 'g']]))
    assert.deepEqual(after.list[0].rights.mailbox, 'lrswi')
    assert.deepEqual(after.notFound, ['nope'])
    const gone = one(await w.call(o, [['Delegation/set', { accountId: account, destroy: [pid(bob), 'nope'] }, 's']]))
    assert.deepEqual(gone.destroyed, [pid(bob)])
    assert.equal(gone.notDestroyed.nope.type, 'notFound')
    assert.equal((await session(bob)).accounts[account], undefined)
  })

  it('sends as another account from the own account with a send right, adding Sender on behalf', async () => {
    const { o, account } = await owner()
    const D = 'https://harakamail.com/jmap/delegation'
    const send = async () => {
      const drafts = one(await w.call(bob, [['Mailbox/get', { accountId: bob.account }, 'm']])).list.find(
        (m: Json) => m.role === 'drafts',
      ).id
      const ident = one(await w.call(bob, [['Identity/get', { accountId: bob.account }, 'i']])).list[0].id
      const before = w.queue.items.length
      const res = await w.call(bob, [
        [
          'Email/set',
          {
            accountId: bob.account,
            create: {
              e: {
                mailboxIds: { [drafts]: true },
                from: [{ email: o.emails[0] }],
                sender: [{ email: 'someone-else@t1.example' }],
                to: [{ email: 'x@elsewhere.example' }],
                subject: 'for the boss',
                bodyStructure: { type: 'text/plain', partId: 'b' },
                bodyValues: { b: { value: 'hi' } },
              },
            },
          },
          'e',
        ],
        ['EmailSubmission/set', { accountId: bob.account, create: { s: { identityId: ident, emailId: '#e' } } }, 's'],
      ])
      const s = res[1][1]
      return { s, body: Buffer.from(w.queue.items[before]?.body ?? []).toString(), item: w.queue.items[before] }
    }
    assert.equal((await send()).s.notCreated.s.type, 'forbiddenFrom')
    one(
      await w.call(o, [
        ['Delegation/set', { accountId: account, create: { b: { principalId: pid(bob), send: 'on-behalf' } } }, 's'],
      ]),
    )
    const sent = await send()
    assert.ok(sent.s.created.s, JSON.stringify(sent.s))
    assert.match(sent.body, new RegExp(`^Sender: ${bob.emails[0]}\\r$`, 'm'))
    assert.doesNotMatch(sent.body, /someone-else/)
    assert.equal(sent.item?.req.mailFrom.address, bob.emails[0])
    assert.equal(sent.item?.req.origin.auth?.principal, bob.id)
    void D
  })

  it('applies a read/unread mode saved after a sharee already opened the account', async () => {
    const { o, account, mailbox } = await owner()
    const carol = CAST.carol
    one(await share(o, account, mailbox, { mayReadItems: true, maySetSeen: true }))
    one(await share(o, account, mailbox, { mayReadItems: true, maySetSeen: true }, carol))
    const query = async (who: Principal) =>
      one(await w.call(who, [['Email/query', { accountId: account, filter: { inMailbox: mailbox } }, 'q']])).ids[0]
    const id = await query(bob)
    await query(carol)
    await w.sharing.setAccountSettings(await w.sharing.actor(o.id), account, { seen: 'shared' })
    one(await w.call(bob, [['Email/set', { accountId: account, update: { [id]: { 'keywords/$seen': true } } }, 's']]))
    const keywords = async (who: Principal) =>
      one(await w.call(who, [['Email/get', { accountId: account, ids: [id], properties: ['keywords'] }, 'g']])).list[0]
        .keywords
    await waitFor(async () => (await keywords(carol)).$seen === true, 'carol sees what bob read')
  })

  it('keeps \\Seen and calendar alerts per user and colours per user (draft-35 §4.3)', async () => {
    const { o, account, mailbox } = await owner()
    one(await share(o, account, mailbox, { mayReadItems: true, maySetSeen: true }))
    const id = one(await w.call(bob, [['Email/query', { accountId: account, filter: { inMailbox: mailbox } }, 'q']]))
      .ids[0]
    one(await w.call(bob, [['Email/set', { accountId: account, update: { [id]: { 'keywords/$seen': true } } }, 's']]))
    const kw = async (who: Principal) =>
      one(await w.call(who, [['Email/get', { accountId: account, ids: [id], properties: ['keywords'] }, 'g']])).list[0]
        .keywords
    assert.deepEqual(await kw(bob), { $seen: true })
    assert.deepEqual(await kw(o), {})
    // a calendar shared read with own per-user state: bob's alert and colour are bob's
    const made = await w.call(o, [
      ['Calendar/set', { accountId: account, create: { c: { name: 'Team', color: 'red' } } }, 'c'],
      [
        'CalendarEvent/set',
        {
          accountId: account,
          create: {
            e: {
              calendarIds: { '#c': true },
              title: 'standup',
              start: '2026-06-01T09:00:00',
              timeZone: 'Etc/UTC',
              duration: 'PT15M',
              alerts: { own: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT1H' } } },
            },
          },
        },
        'e',
      ],
    ])
    const cal = made[0][1].created.c.id
    const ev = made[1][1].created.e.id
    one(
      await w.call(o, [
        [
          'Calendar/set',
          {
            accountId: account,
            update: { [cal]: { [`shareWith/${pid(bob)}`]: { mayReadItems: true, mayUpdatePrivate: true } } },
          },
          's',
        ],
      ]),
    )
    const r = one(
      await w.call(bob, [
        [
          'CalendarEvent/set',
          {
            accountId: account,
            update: {
              [ev]: {
                alerts: { mine: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT5M' } } },
                keywords: { mine: true },
              },
            },
          },
          's',
        ],
        ['Calendar/set', { accountId: account, update: { [cal]: { color: 'blue' } } }, 'c'],
      ]),
    )
    assert.equal(r.updated[ev], null)
    const theirs = await w.call(bob, [
      ['CalendarEvent/get', { accountId: account, ids: [ev], properties: ['alerts', 'keywords', 'title'] }, 'g'],
      ['Calendar/get', { accountId: account, ids: [cal], properties: ['color', 'myRights'] }, 'c'],
    ])
    assert.deepEqual(Object.keys(theirs[0][1].list[0].alerts), ['mine'])
    assert.deepEqual(theirs[0][1].list[0].keywords, { mine: true })
    assert.equal(theirs[1][1].list[0].color, 'blue')
    assert.equal(theirs[1][1].list[0].myRights.mayWriteAll, false)
    const owners = await w.call(o, [
      ['CalendarEvent/get', { accountId: account, ids: [ev], properties: ['alerts', 'keywords'] }, 'g'],
      ['Calendar/get', { accountId: account, ids: [cal], properties: ['color'] }, 'c'],
    ])
    assert.deepEqual(Object.keys(owners[0][1].list[0].alerts), ['own'])
    assert.equal(owners[0][1].list[0].keywords, undefined)
    assert.equal(owners[1][1].list[0].color, 'red')
  })

  it('pushes the owner account to the sharee, and a new share as it happens (RFC 8620 §7)', async () => {
    const { o, account, mailbox } = await owner()
    const res = await fetch(`${w.url}/jmap/eventsource?types=*&closeafter=no&ping=0`, {
      headers: { authorization: `Basic ${Buffer.from(`${bob.name}:pw-${bob.id}`).toString('base64')}` },
    })
    const ev = events(res)
    await ev.ready
    try {
      one(await share(o, account, mailbox, { mayReadItems: true }))
      // the new account arrives with all its states; bob's own account with its new ShareNotification state
      await waitFor(() => ev.got.find((c) => c[account]?.Email), 'a ShareNotification StateChange')
      await waitFor(() => ev.got.find((c) => c[bob.account as string]?.ShareNotification), 'a StateChange')
      const seen = ev.got.length
      const view = await w.sharing.openMail(await w.sharing.actor(o.id), account)
      const writer = view.blobWriter()
      await writer.write(Buffer.from('Subject: more\r\nMessage-ID: <more@x>\r\n\r\nx\r\n'))
      await view.append(mailbox, [{ blob: await writer.commit(), flags: [], internalDate: Date.now() }], {
        protocol: 'deliver',
        session: null,
      })
      await view.close()
      await waitFor(() => ev.got.slice(seen).find((c) => c[account]?.Email), 'an Email StateChange')
    } finally {
      await ev.cancel()
    }
  })

  it('follows a share granted while the push channel starts', async () => {
    const { o, account, mailbox } = await owner()
    // the user's share events are the channel's last read before it follows access changes: share right after it
    const sharing = w.sharing as { shareEvents: SharingService['shareEvents'] }
    const read = sharing.shareEvents
    sharing.shareEvents = async (...args) => {
      const out = await read.apply(w.sharing, args)
      sharing.shareEvents = read
      one(await share(o, account, mailbox, { mayReadItems: true }))
      return out
    }
    const res = await fetch(`${w.url}/jmap/eventsource?types=*&closeafter=no&ping=0`, {
      headers: { authorization: `Basic ${Buffer.from(`${bob.name}:pw-${bob.id}`).toString('base64')}` },
    })
    const ev = events(res)
    try {
      await waitFor(() => ev.got.find((c) => c[account]?.Email), 'an Email StateChange', { timeoutMs: 10_000 })
    } finally {
      await ev.cancel()
    }
  })

  it('refuses to change the owner in shareWith and returns the normalised rights (RFC 8620 §5.3)', async () => {
    const { o, account, mailbox } = await owner()
    const r = one(
      await w.call(o, [
        [
          'Mailbox/set',
          {
            accountId: account,
            update: { [mailbox]: { shareWith: { [pid(o)]: { mayReadItems: true } } } },
            create: { n: { name: 'New', shareWith: { [pid(bob)]: { mayRename: true, mayReadItems: true } } } },
          },
          's',
        ],
      ]),
    )
    assert.deepEqual(r.notUpdated[mailbox].properties, ['shareWith'])
    // x needs mayRename and mayDelete: only lr is granted, and the server says so
    assert.equal(r.created.n.shareWith[pid(bob)].mayRename, false)
    assert.equal(r.created.n.shareWith[pid(bob)].mayReadItems, true)
  })

  it('writes nothing of a Mailbox/set update that is refused (RFC 8620 §5.3)', async () => {
    const { o, account, mailbox } = await owner()
    const r = one(
      await w.call(o, [
        [
          'Mailbox/set',
          {
            accountId: account,
            update: { [mailbox]: { [`shareWith/${pid(bob)}`]: { mayReadItems: true }, sortOrder: 7, name: '' } },
          },
          's',
        ],
      ]),
    )
    assert.deepEqual(r.notUpdated[mailbox].properties, ['name'])
    const got = one(await w.call(o, [['Mailbox/get', { accountId: account, ids: [mailbox] }, 'g']])).list[0]
    assert.deepEqual([got.shareWith, got.sortOrder, got.name], [{}, 0, 'Shared'])
  })

  it('answers the edges of Principal/getAvailability, Principal/query and shareWith', async () => {
    const { o, account, mailbox } = await owner()
    // a tentative and a confirmed event, free/busy for bob
    const made = await w.call(o, [
      ['Calendar/set', { accountId: account, create: { c: { name: 'Busy' } } }, 'c'],
      [
        'CalendarEvent/set',
        {
          accountId: account,
          create: {
            t: {
              calendarIds: { '#c': true },
              title: 't',
              start: '2026-07-01T09:00:00',
              timeZone: 'Etc/UTC',
              duration: 'PT1H',
              status: 'tentative',
            },
            f: {
              calendarIds: { '#c': true },
              title: 'f',
              start: '2026-07-02T09:00:00',
              timeZone: 'Etc/UTC',
              duration: 'PT1H',
            },
          },
        },
        'e',
      ],
    ])
    const cal = made[0][1].created.c.id
    one(
      await w.call(o, [
        [
          'Calendar/set',
          { accountId: account, update: { [cal]: { [`shareWith/${pid(bob)}`]: { mayReadFreeBusy: true } } } },
          's',
        ],
      ]),
    )
    const ask = (args: Record<string, unknown>) =>
      w.call(bob, [['Principal/getAvailability', { accountId: bob.account, id: pid(o), ...args }, 'a']])
    const busy = one(await ask({ utcStart: '2026-07-01T00:00:00Z', utcEnd: '2026-07-03T00:00:00Z' }))
    assert.deepEqual(
      busy.list.map((b: Json) => [b.utcStart, b.busyStatus, b.event]),
      [
        ['2026-07-01T09:00:00Z', 'tentative', null],
        ['2026-07-02T09:00:00Z', 'confirmed', null],
      ],
    )
    assert.equal((await ask({ utcStart: 'x', utcEnd: '2026-07-03T00:00:00Z' }))[0][1].type, 'invalidArguments')
    assert.equal(
      (await ask({ utcStart: '2026-01-01T00:00:00Z', utcEnd: '2028-01-01T00:00:00Z' }))[0][1].type,
      'invalidArguments',
    )
    const query = await w.call(bob, [
      [
        'Principal/query',
        {
          accountId: bob.account,
          filter: { operator: 'OR', conditions: [{ name: 'Carol' }, { email: 'dave' }, { type: 'resource' }] },
          sort: [{ property: 'email', isAscending: false }],
          position: 0,
          limit: 5,
        },
        'q',
      ],
    ])
    assert.deepEqual(one(query).ids, [pid(CAST.carol)])
    const bad = await w.call(o, [
      [
        'Mailbox/set',
        {
          accountId: account,
          update: {
            [mailbox]: { shareWith: { [pid(bob)]: { mayReadItems: 'yes' } } },
          },
          create: {
            a: { name: 'A', shareWith: 'everyone' },
            b: { name: 'B', shareWith: { [pid(bob)]: { mayFly: true } } },
          },
        },
        's',
      ],
    ])
    const r = one(bad)
    assert.deepEqual(r.notUpdated[mailbox].properties, ['shareWith'])
    assert.equal(r.notCreated.a.type, 'invalidProperties')
    assert.equal(r.notCreated.b.type, 'invalidProperties')
    // shareWith null removes every entry
    one(await share(o, account, mailbox, { mayReadItems: true }))
    one(await w.call(o, [['Mailbox/set', { accountId: account, update: { [mailbox]: { shareWith: null } } }, 's']]))
    const after = one(
      await w.call(o, [['Mailbox/get', { accountId: account, ids: [mailbox], properties: ['shareWith'] }, 'g']]),
    )
    assert.deepEqual(after.list[0].shareWith, {})
  })

  it('shares address books and calendars on create, and keeps mail out of a calendar-only share', async () => {
    const { o, account } = await owner()
    const made = await w.call(o, [
      [
        'AddressBook/set',
        { accountId: account, create: { b: { name: 'Team', shareWith: { [pid(bob)]: { mayRead: true } } } } },
        'b',
      ],
      [
        'Calendar/set',
        { accountId: account, create: { c: { name: 'Team', shareWith: { [pid(bob)]: { mayReadItems: true } } } } },
        'c',
      ],
    ])
    assert.ok(made[0][1].created.b.id, JSON.stringify(made[0][1]))
    assert.equal(made[0][1].created.b.shareWith, undefined)
    assert.ok(made[1][1].created.c.id)
    const s = await session(bob)
    const caps = Object.keys(s.accounts[account].accountCapabilities)
    assert.ok(caps.includes('urn:ietf:params:jmap:contacts') && caps.includes('urn:ietf:params:jmap:calendars'))
    assert.ok(!caps.includes('urn:ietf:params:jmap:mail'))
    const mail = await w.call(bob, [['Mailbox/get', { accountId: account }, 'm']])
    assert.equal(mail[0][1].type, 'accountNotSupportedByMethod')
    const vacation = await w.call(bob, [['VacationResponse/get', { accountId: account }, 'v']])
    assert.equal(vacation[0][1].type, 'accountNotSupportedByMethod')
    const up = await fetch(`${w.url}/jmap/upload/${account}/`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`${bob.name}:pw-${bob.id}`).toString('base64')}` },
      body: 'x',
    })
    assert.equal(up.status, 404)
    const books = one(await w.call(bob, [['AddressBook/get', { accountId: account }, 'b']]))
    assert.equal(books.list[0].myRights.mayWrite, false)
    assert.equal(books.list[0].shareWith, null)
    // the sharee subscribes its own copy; the owner's stays as it was
    const sub = one(
      await w.call(bob, [
        ['AddressBook/set', { accountId: account, update: { [books.list[0].id]: { isSubscribed: false } } }, 's'],
      ]),
    )
    assert.equal(sub.updated[books.list[0].id], null)
  })

  it('refuses Delegation shapes it cannot store, and the owner as a delegate', async () => {
    const { o, account } = await owner()
    const r = one(
      await w.call(o, [
        [
          'Delegation/set',
          {
            accountId: account,
            create: {
              a: { principalId: pid(bob), rights: 'all' },
              b: { principalId: pid(bob), rights: { mailbox: 7 } },
              c: { rights: {} },
              d: { principalId: pid(o), rights: { mailbox: 'lr' } },
              e: { principalId: pid(bob), colour: 'red' },
            },
          },
          's',
        ],
      ]),
    )
    assert.deepEqual(r.notCreated.a.properties, ['rights'])
    assert.deepEqual(r.notCreated.b.properties, ['rights/mailbox'])
    assert.deepEqual(r.notCreated.c.properties, ['principalId'])
    assert.equal(r.notCreated.d.type, 'invalidProperties')
    assert.deepEqual(r.notCreated.e.properties, ['colour'])
  })

  it('reads and refuses identities of another account by id; the own account may add a send-as identity', async () => {
    const { o, account } = await owner()
    one(
      await w.call(o, [
        ['Delegation/set', { accountId: account, create: { b: { principalId: pid(bob), send: 'as' } } }, 's'],
      ]),
    )
    const all = one(await w.call(bob, [['Identity/get', { accountId: account }, 'i']]))
    const res = await w.call(bob, [
      ['Identity/get', { accountId: account, ids: [all.list[0].id, 'nope'], properties: ['email'] }, 'g'],
      [
        'Identity/set',
        { accountId: account, update: { [all.list[0].id]: { name: 'x' } }, destroy: [all.list[0].id] },
        's',
      ],
      ['Identity/set', { accountId: bob.account, create: { boss: { email: o.emails[0], name: 'For the boss' } } }, 'o'],
    ])
    assert.deepEqual(res[0][1].list, [{ id: all.list[0].id, email: o.emails[0] }])
    assert.deepEqual(res[0][1].notFound, ['nope'])
    assert.equal(res[1][1].notUpdated[all.list[0].id].type, 'forbidden')
    assert.equal(res[1][1].notDestroyed[all.list[0].id].type, 'forbidden')
    assert.ok(res[2][1].created.boss.id)
    // without the right, no identities and no send-as identity
    one(await w.call(o, [['Delegation/set', { accountId: account, destroy: [pid(bob)] }, 's']]))
    // and the identity made with it no longer sends: MDN/send checks From per send like EmailSubmission
    const inbox = one(await w.call(bob, [['Mailbox/get', { accountId: bob.account }, 'm']])).list.find(
      (m: Json) => m.role === 'inbox',
    ).id
    const mdn = await w.call(bob, [
      [
        'Email/set',
        {
          accountId: bob.account,
          create: {
            e: {
              mailboxIds: { [inbox]: true },
              from: [{ email: 'x@elsewhere.example' }],
              'header:Disposition-Notification-To:asAddresses': [{ email: 'x@elsewhere.example' }],
              subject: 'read?',
              bodyStructure: { type: 'text/plain', partId: 'b' },
              bodyValues: { b: { value: 'hi' } },
            },
          },
        },
        'e',
      ],
      [
        'MDN/send',
        {
          accountId: bob.account,
          identityId: res[2][1].created.boss.id,
          send: {
            m: {
              forEmailId: '#e',
              finalRecipient: `rfc822; ${bob.emails[0]}`,
              disposition: { actionMode: 'manual-action', sendingMode: 'mdn-sent-manually', type: 'displayed' },
            },
          },
          onSuccessUpdateEmail: { '#m': { 'keywords/$mdnsent': true } },
        },
        'n',
      ],
    ])
    assert.equal(mdn[1][1].notSent?.m?.type, 'forbiddenFrom', JSON.stringify(mdn[1]))
    const { o: other } = await owner()
    const none = await w.call(bob, [
      ['Identity/set', { accountId: bob.account, create: { x: { email: other.emails[0] } } }, 's'],
    ])
    assert.equal(none[0][1].notCreated.x.type, 'forbiddenFrom')
  })

  it('lists ShareNotifications newest last by default and counts them on request', async () => {
    const { o, account, mailbox } = await owner()
    one(await share(o, account, mailbox, { mayReadItems: true }))
    const q = one(
      await w.call(bob, [
        [
          'ShareNotification/query',
          { accountId: bob.account, filter: { before: '2999-01-01T00:00:00Z', after: null }, calculateTotal: true },
          'q',
        ],
      ]),
    )
    assert.ok(q.total >= 1)
    assert.equal(q.ids.length, q.total)
  })

  it('offers the company directory as a read-only address book in the own account', async () => {
    const books = one(await w.call(bob, [['AddressBook/get', { accountId: bob.account }, 'b']]))
    const dir = books.list.find((b: Json) => b.id === 'directory')
    assert.deepEqual(
      [dir.name, dir.myRights],
      ['Directory', { mayRead: true, mayWrite: false, mayShare: false, mayDelete: false }],
    )
    const res = await w.call(bob, [
      ['ContactCard/query', { accountId: bob.account, filter: { inAddressBook: 'directory' } }, 'q'],
      [
        'ContactCard/get',
        { accountId: bob.account, '#ids': { resultOf: 'q', name: 'ContactCard/query', path: '/ids' } },
        'g',
      ],
    ])
    const cards = res[1][1].list as Json[]
    const names = cards.map((c) => c.name?.full)
    assert.ok(names.includes('Carol') && names.includes('Bob'), JSON.stringify(names))
    assert.ok(!names.includes('Dave'), 'another tenant stays out')
    const team = cards.find((c) => c.name?.full === 'team')
    assert.equal(team.kind, 'group')
    const carol = cards.find((c) => c.name?.full === 'Carol')
    const write = one(
      await w.call(bob, [
        [
          'ContactCard/set',
          {
            accountId: bob.account,
            create: { n: { addressBookIds: { directory: true }, name: { full: 'Nope' } } },
            update: { [carol.id]: { name: { full: 'Changed' } } },
            destroy: [carol.id],
          },
          's',
        ],
      ]),
    )
    assert.equal(write.notCreated.n.type, 'forbidden')
    assert.equal(write.notUpdated[carol.id].type, 'forbidden')
    assert.equal(write.notDestroyed[carol.id].type, 'forbidden')
    const book = one(
      await w.call(bob, [
        [
          'AddressBook/set',
          { accountId: bob.account, update: { directory: { name: 'Mine' } }, destroy: ['directory'] },
          's',
        ],
      ]),
    )
    assert.equal(book.notUpdated.directory.type, 'forbidden')
    assert.equal(book.notDestroyed.directory.type, 'forbidden')
    // a card moved into it is refused as well
    const own = one(
      await w.call(bob, [
        [
          'ContactCard/set',
          {
            accountId: bob.account,
            create: { m: { addressBookIds: { [books.list[0].id]: true }, name: { full: 'Mine' } } },
          },
          's',
        ],
      ]),
    ).created.m.id
    const moved = one(
      await w.call(bob, [
        [
          'ContactCard/set',
          { accountId: bob.account, update: { [own]: { addressBookIds: { directory: true } } } },
          's',
        ],
      ]),
    )
    assert.equal(moved.notUpdated[own].type, 'forbidden')
  })

  it('does not autosave colleagues the directory already has', async () => {
    const drafts = one(await w.call(bob, [['Mailbox/get', { accountId: bob.account }, 'm']])).list.find(
      (m: Json) => m.role === 'drafts',
    ).id
    const ident = one(await w.call(bob, [['Identity/get', { accountId: bob.account }, 'i']])).list[0].id
    const sent = await w.call(bob, [
      [
        'Email/set',
        {
          accountId: bob.account,
          create: {
            e: {
              mailboxIds: { [drafts]: true },
              from: [{ email: bob.emails[0] }],
              to: [{ email: CAST.carol.emails[0] }, { email: 'stranger@elsewhere.example' }],
              subject: 'hello',
              bodyStructure: { type: 'text/plain', partId: 'b' },
              bodyValues: { b: { value: 'hi' } },
            },
          },
        },
        'e',
      ],
      ['EmailSubmission/set', { accountId: bob.account, create: { s: { identityId: ident, emailId: '#e' } } }, 's'],
    ])
    assert.ok(sent[1][1].created.s, JSON.stringify(sent[1][1]))
    const saved = await w.call(bob, [
      ['ContactCard/query', { accountId: bob.account, filter: { email: 'stranger@elsewhere.example' } }, 'q'],
      ['ContactCard/query', { accountId: bob.account, filter: { email: CAST.carol.emails[0] } }, 'c'],
    ])
    assert.equal(saved[0][1].ids.length, 1)
    assert.equal(saved[1][1].ids.length, 1, 'only the directory card')
  })

  it("fires the user's own alerts of a subscribed shared calendar, never the owner's", async () => {
    const { o, account } = await owner()
    const start = new Date(w.now() + 3_600_000).toISOString().slice(0, 19)
    const made = await w.call(o, [
      ['Calendar/set', { accountId: account, create: { c: { name: 'Shared' } } }, 'c'],
      [
        'CalendarEvent/set',
        { accountId: account, create: { e: { calendarIds: { '#c': true }, title: 'x', start, timeZone: 'Etc/UTC' } } },
        'e',
      ],
    ])
    const cal = made[0][1].created.c.id
    const ev = made[1][1].created.e.id
    one(
      await w.call(o, [
        [
          'Calendar/set',
          {
            accountId: account,
            update: { [cal]: { [`shareWith/${pid(bob)}`]: { mayReadItems: true, mayUpdatePrivate: true } } },
          },
          's',
        ],
      ]),
    )
    const res = await fetch(`${w.url}/jmap/eventsource?types=CalendarAlert&closeafter=no&ping=0`, {
      headers: { authorization: `Basic ${Buffer.from(`${bob.name}:pw-${bob.id}`).toString('base64')}` },
    })
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    const alerts: Json[] = []
    let buf = ''
    let watching = false
    const reading = (async () => {
      for (;;) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }))
        if (done) return
        // the stream's first bytes follow the alert watch: alerts from now on fire
        watching = true
        buf += new TextDecoder().decode(value)
        for (const m of buf.matchAll(/event: calendarAlert\ndata: (.*)\n\n/g)) alerts.push(JSON.parse(m[1] as string))
        buf = buf.slice(buf.lastIndexOf('\n\n') + 2)
      }
    })()
    try {
      await waitFor(() => watching, 'the alert watch')
      // whole seconds, rounded up, at least 2 s ahead: a trigger already past when the two sets land never fires
      const when = new Date(Math.ceil((w.now() + 2000) / 1000) * 1000).toISOString().replace(/\.\d+Z$/, 'Z')
      const absolute = { '@type': 'Alert', action: 'display', trigger: { '@type': 'AbsoluteTrigger', when } }
      one(
        await w.call(o, [
          ['CalendarEvent/set', { accountId: account, update: { [ev]: { alerts: { owners: absolute } } } }, 's'],
        ]),
      )
      one(
        await w.call(bob, [
          ['CalendarEvent/set', { accountId: account, update: { [ev]: { alerts: { bobs: absolute } } } }, 's'],
        ]),
      )
      await waitFor(() => alerts.length > 0, 'a calendarAlert')
      // the owner's alert, due at the same time, would arrive in the same tick
      await new Promise((r) => setTimeout(r, 300))
      assert.deepEqual(
        alerts.map((a) => [a.accountId, a.calendarEventId, a.alertId]),
        [[account, ev, 'bobs']],
      )
    } finally {
      await reader.cancel()
      await reading
    }
  })

  it("fires a sharee's own alert written after the watch started, with no change by the owner", async () => {
    const { o, account } = await owner()
    const start = new Date(w.now() + 3_600_000).toISOString().slice(0, 19)
    const made = await w.call(o, [
      ['Calendar/set', { accountId: account, create: { c: { name: 'Shared' } } }, 'c'],
      [
        'CalendarEvent/set',
        { accountId: account, create: { e: { calendarIds: { '#c': true }, title: 'x', start, timeZone: 'Etc/UTC' } } },
        'e',
      ],
    ])
    const cal = made[0][1].created.c.id
    const ev = made[1][1].created.e.id
    one(
      await w.call(o, [
        [
          'Calendar/set',
          {
            accountId: account,
            update: { [cal]: { [`shareWith/${pid(bob)}`]: { mayReadItems: true, mayUpdatePrivate: true } } },
          },
          's',
        ],
      ]),
    )
    const res = await fetch(`${w.url}/jmap/eventsource?types=CalendarAlert&closeafter=no&ping=0`, {
      headers: { authorization: `Basic ${Buffer.from(`${bob.name}:pw-${bob.id}`).toString('base64')}` },
    })
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    const alerts: Json[] = []
    let buf = ''
    let watching = false
    const reading = (async () => {
      for (;;) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }))
        if (done) return
        // the stream's first bytes follow the alert watch: alerts from now on fire
        watching = true
        buf += new TextDecoder().decode(value)
        for (const m of buf.matchAll(/event: calendarAlert\ndata: (.*)\n\n/g)) alerts.push(JSON.parse(m[1] as string))
        buf = buf.slice(buf.lastIndexOf('\n\n') + 2)
      }
    })()
    try {
      await waitFor(() => watching, 'the alert watch')
      // whole seconds, rounded up, at least 2 s ahead: a trigger already past when the set lands never fires
      const when = new Date(Math.ceil((w.now() + 2000) / 1000) * 1000).toISOString().replace(/\.\d+Z$/, 'Z')
      const absolute = { '@type': 'Alert', action: 'display', trigger: { '@type': 'AbsoluteTrigger', when } }
      one(
        await w.call(bob, [
          ['CalendarEvent/set', { accountId: account, update: { [ev]: { alerts: { bobs: absolute } } } }, 's'],
        ]),
      )
      await waitFor(() => alerts.length > 0, 'a calendarAlert')
      assert.deepEqual(
        alerts.map((a) => [a.accountId, a.calendarEventId, a.alertId]),
        [[account, ev, 'bobs']],
      )
    } finally {
      await reader.cancel()
      await reading
    }
  })

  it('Mailbox/get returns live sharee myRights and null shareWith after group membership revocation (no stale view cache)', async () => {
    const { createServer } = await import('haraka-suite')
    const { directoryServiceRef } = await import('#auth')
    const { queueStoreRef } = await import('haraka/queue')
    const { sharingServiceRef } = await import('#store')
    const { matrixDirectory, passwordOf, USING } = await import('./matrix/world.ts')
    const { memoryQueue } = await import('./support.ts')

    const own = person('ttl-owner', T1)
    const grp: Principal = {
      id: 'p-ttl-grp' as Principal['id'],
      kind: 'group',
      name: 'ttl-grp',
      displayName: 'TTL Group',
      emails: [],
      account: null,
      tenant: T1,
      disabled: false,
      memberOf: [],
    }
    const member = person('ttl-member', T1, ['ttl-grp'])
    const directory = matrixDirectory([own, grp, member])
    const server = await createServer({
      config: {
        services: ['store', 'jmap'],
        store: {
          main: { driver: 'memory', blob: 'memory', search: 'none' },
          sharing: { membership_ttl: '10ms', users_may_share_with_anyone: 'true', freebusy: 'none' },
        },
        smtp: { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' }, main: { host_list: 'example.com' } },
        http: { main: { host: '127.0.0.1', port: 0 } },
        me: 'mx.test',
      },
      log: { sinks: [], level: 'error' },
      services: [
        { ref: directoryServiceRef, impl: directory },
        { ref: queueStoreRef, impl: memoryQueue() },
      ],
    })
    await server.listen()
    const url = `http://127.0.0.1:${server.http?.port}`
    const call = async (who: Principal, calls: readonly (readonly [string, Record<string, unknown>, string])[]) => {
      const res = await fetch(`${url}/jmap/api`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${who.name}:${passwordOf(who.id)}`).toString('base64')}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ using: USING, methodCalls: calls }),
      })
      assert.equal(res.status, 200)
      return ((await res.json()) as { methodResponses: Json[] }).methodResponses
    }
    try {
      const sharing = server.services.get(sharingServiceRef)
      const account = own.account as AccountId
      const view = await sharing.openMail(await sharing.actor(own.id), account)
      const mb = await view.createMailbox('Shared', {}, { protocol: 'imap', session: null })
      await view.close()

      // Share with group (mayReadItems + mayShare) and directly with member (mayReadItems only)
      one(
        await call(own, [
          [
            'Mailbox/set',
            {
              accountId: account,
              update: {
                [mb.id]: {
                  [`shareWith/${pid(grp)}`]: { mayReadItems: true, mayShare: true },
                  [`shareWith/${pid(member)}`]: { mayReadItems: true },
                },
              },
            },
            's',
          ],
        ]),
      )

      // Member sees combined rights (mayShare from group) and shareWith, and never owner-only rights
      const got1 = one(await call(member, [['Mailbox/get', { accountId: account, ids: [mb.id] }, 'g1']]))
      assert.equal(got1.list[0].myRights.mayReadItems, true)
      assert.equal(got1.list[0].myRights.mayShare, true)
      assert.equal(got1.list[0].myRights.mayDelete, false)
      assert.ok(got1.list[0].shareWith !== null)

      // Remove member from group WITHOUT modifying mailbox ACL (no mailbox modseq change) and wait past membership_ttl
      directory.add({ ...member, memberOf: [] })
      await new Promise((r) => setTimeout(r, 25))

      // Mailbox/get MUST re-read live rights instead of serving stale cached mb.myRights from AccountView!
      const got2 = one(
        await call(member, [
          ['Mailbox/get', { accountId: account, ids: [mb.id], properties: ['myRights', 'shareWith'] }, 'g2'],
        ]),
      )
      assert.equal(got2.list[0].myRights.mayReadItems, true)
      assert.equal(got2.list[0].myRights.mayShare, false, 'stale mayShare right must not persist after group removal')
      assert.equal(got2.list[0].myRights.mayDelete, false)
      assert.equal(got2.list[0].shareWith, null, 'shareWith must be null once mayShare is lost')
    } finally {
      await server.close()
    }
  })
})
