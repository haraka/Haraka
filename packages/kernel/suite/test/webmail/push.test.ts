import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import type { Id } from '../../src/webmail/jmap/types.ts'
import {
  fetchNewMail,
  type NewMail,
  needsHomeScreen,
  newMailNotice,
  noticeUrl,
  oneAtATime,
  openNotice,
  type AppWindow,
  type MailNotice,
  type PushEmail,
  type PushMark,
  pushAction,
  pushNotices,
  registerPush,
  vapidKey,
  verifyPush,
} from '../../src/webmail/push.ts'

function client(responses: unknown[], caps: Record<string, unknown> = {}, seen: unknown[] = []) {
  return new JmapClient({
    sessionUrl: 'http://x/s',
    fetch: async (url, init) => {
      if (url === 'http://x/s')
        return Response.json({
          capabilities: { 'urn:ietf:params:jmap:core': { maxCallsInRequest: 8 }, ...caps },
          accounts: {},
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
          apiUrl: '/api',
          downloadUrl: '/d',
          uploadUrl: '/u',
          eventSourceUrl: '/e',
          state: '1',
          username: 'u',
        })
      const body = JSON.parse(String(init?.body)) as { methodCalls: [string, Record<string, unknown>, string][] }
      seen.push(body.methodCalls[0])
      return Response.json({
        methodResponses: [[body.methodCalls[0]?.[0], responses.shift(), body.methodCalls[0]?.[2]]],
      })
    },
  })
}

test('vapidKey reads RFC 9749 applicationServerKey', async () => {
  const c = client([], { 'urn:ietf:params:jmap:webpush-vapid': { applicationServerKey: 'BPk' } })
  await c.connect()
  assert.equal(vapidKey(c), 'BPk')
  const none = client([])
  await none.connect()
  assert.equal(vapidKey(none), null)
  const keyless = client([], { 'urn:ietf:params:jmap:webpush-vapid': {} })
  await keyless.connect()
  assert.equal(vapidKey(keyless), null)
})

const SUB = { endpoint: 'https://push.example/x', keys: { p256dh: 'pk', auth: 'au' } }
const NOW = Date.parse('2030-01-01T00:00:00Z')
const FAR = '2030-01-08T00:00:00Z'

test('registerPush makes one subscription for a new endpoint, destroying the device others', async () => {
  const seen: unknown[] = []
  const c = client(
    [
      {
        list: [
          { id: 'P1', deviceClientId: 'dev1', verificationCode: 'v', expires: FAR, types: ['EmailDelivery'] },
          { id: 'P2', deviceClientId: 'dev1', verificationCode: 'v', expires: FAR, types: ['Email'] },
          { id: 'P3', deviceClientId: 'other', verificationCode: 'v', expires: FAR, types: ['EmailDelivery'] },
        ],
      },
      { created: { p: { id: 'P4' } }, destroyed: ['P1', 'P2'] },
    ],
    {},
    seen,
  )
  const known = { id: 'P1', endpoint: 'https://push.example/old' }
  assert.deepEqual(await registerPush(c, SUB, 'dev1', known, NOW), {
    registration: { id: 'P4', endpoint: SUB.endpoint },
    created: true,
  })
  assert.deepEqual(seen[1], [
    'PushSubscription/set',
    {
      create: {
        p: {
          deviceClientId: 'dev1',
          url: 'https://push.example/x',
          keys: { p256dh: 'pk', auth: 'au' },
          types: ['EmailDelivery'],
        },
      },
      destroy: ['P1', 'P2'],
    },
    'c2',
  ])
})

test('registerPush keeps the subscription it made for the same endpoint', async () => {
  const seen: unknown[] = []
  const P1 = { id: 'P1', deviceClientId: 'dev1', verificationCode: 'v', expires: FAR, types: ['EmailDelivery'] }
  const c = client([{ list: [P1] }, { list: [P1, { ...P1, id: 'P2' }] }, { destroyed: ['P2'] }], {}, seen)
  const known = { id: 'P1', endpoint: SUB.endpoint }
  assert.deepEqual(await registerPush(c, SUB, 'dev1', known, NOW), { registration: known, created: false })
  assert.equal(seen.length, 1, 'nothing to change: no set')
  assert.deepEqual(await registerPush(c, SUB, 'dev1', known, NOW), { registration: known, created: false })
  assert.deepEqual(seen[2], ['PushSubscription/set', { destroy: ['P2'] }, 'c3'])
})

test('registerPush moves a kept subscription to PUSH_TYPES and renews it before it expires', async () => {
  const seen: unknown[] = []
  const soon = new Date(NOW + 86_400_000).toISOString()
  const c = client(
    [
      { list: [{ id: 'P1', deviceClientId: 'dev1', verificationCode: 'v', expires: FAR, types: ['Email'] }] },
      { updated: { P1: null } },
      { list: [{ id: 'P1', deviceClientId: 'dev1', verificationCode: 'v', expires: soon, types: ['EmailDelivery'] }] },
      { updated: { P1: { expires: FAR } } },
    ],
    {},
    seen,
  )
  const known = { id: 'P1', endpoint: SUB.endpoint }
  await registerPush(c, SUB, 'dev1', known, NOW)
  assert.deepEqual(seen[1], ['PushSubscription/set', { update: { P1: { types: ['EmailDelivery'] } } }, 'c2'])
  await registerPush(c, SUB, 'dev1', known, NOW)
  assert.deepEqual(seen[3], ['PushSubscription/set', { update: { P1: { expires: null } } }, 'c4'])
})

test('registerPush makes a new subscription when the known one is gone or unverified, or none is known', async () => {
  const unverified = {
    id: 'P1',
    deviceClientId: 'dev1',
    verificationCode: null,
    expires: FAR,
    types: ['EmailDelivery'],
  }
  const known = { id: 'P1', endpoint: SUB.endpoint }
  const cases: [string, unknown[], typeof known | null][] = [
    ['unknown to the server', [], known],
    ['unverified', [unverified], known],
    ['nothing remembered (made before the webmail remembered it)', [{ ...unverified, verificationCode: 'v' }], null],
  ]
  for (const [what, list, known] of cases) {
    const seen: unknown[] = []
    const c = client([{ list }, { created: { p: { id: 'P9' } } }], {}, seen)
    const got = await registerPush(c, SUB, 'dev1', known, NOW)
    assert.deepEqual(got, { registration: { id: 'P9', endpoint: SUB.endpoint }, created: true }, what)
    const set = (seen[1] as [string, { destroy?: Id[] }])[1]
    assert.deepEqual(set.destroy ?? [], list.length ? ['P1'] : [], what)
  }
})

test('registerPush throws when the server refuses the subscription', async () => {
  const c = client([
    { list: [] },
    { notCreated: { p: { type: 'invalidProperties', description: 'push endpoints must be https' } } },
    { list: [] },
    { notCreated: null },
  ])
  await assert.rejects(registerPush(c, SUB, 'dev1', null, NOW), /must be https/)
  await assert.rejects(registerPush(c, SUB, 'dev1', null, NOW), /refused the push subscription/)
})

test('verifyPush', async () => {
  const c = client([
    { updated: { P1: null } },
    { notUpdated: { P1: { type: 'invalidProperties', description: 'bad code' } } },
    { notUpdated: { P1: { type: 'forbidden' } } },
  ])
  await verifyPush(c, 'P1', '123')
  await assert.rejects(verifyPush(c, 'P1', 'x'), /bad code/)
  await assert.rejects(verifyPush(c, 'P1', 'x'), /forbidden/)
})

test('oneAtATime starts each task after the one before settles, also a failed one', async () => {
  const inTurn = oneAtATime()
  const log: string[] = []
  let release = () => {}
  const first = inTurn(async () => {
    log.push('first start')
    await new Promise<void>((r) => {
      release = r
    })
    log.push('first end')
    throw new Error('lookup failed')
  })
  const second = inTurn(async () => {
    log.push('second')
    return 2
  })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['first start'])
  release()
  await assert.rejects(first, /lookup failed/)
  assert.equal(await second, 2)
  assert.deepEqual(log, ['first start', 'first end', 'second'])
})

test('pushAction', () => {
  assert.deepEqual(
    pushAction('{"@type":"PushVerification","pushSubscriptionId":"P1","verificationCode":"c"}', '/webmail/'),
    {
      kind: 'verify',
      id: 'P1',
      code: 'c',
    },
  )
  assert.deepEqual(
    pushAction(
      '{"@type":"StateChange","changed":{"A":{"EmailDelivery":"5"},"B":{"Email":"2"},"C":{"Mailbox":"1"}}}',
      '/webmail/',
    ),
    {
      kind: 'notify',
      title: 'New mail',
      body: 'You have new messages',
      tag: 'new-mail',
      url: '/webmail/#/',
      count: 0,
      lines: [],
      accounts: ['A', 'B'],
    },
  )
  assert.equal(pushAction('{"@type":"StateChange","changed":{"A":{"Mailbox":"5"}}}', '/'), null)
  assert.equal(pushAction('{"@type":"StateChange"}', '/'), null)
  assert.equal(pushAction('not json', '/'), null)
  assert.equal(pushAction('7', '/'), null)
  assert.equal(pushAction('{"@type":"PushVerification"}', '/'), null)
})

const MAIL = 'urn:ietf:params:jmap:mail'

test('fetchNewMail asks for the newest unread mail in one request, in query order', async () => {
  let body: { using: string[]; methodCalls: [string, Record<string, unknown>, string][] } | undefined
  let requests = 0
  const c = new JmapClient({
    sessionUrl: 'http://x/s',
    fetch: async (url, init) => {
      if (url === 'http://x/s')
        return Response.json({
          capabilities: { 'urn:ietf:params:jmap:core': { maxCallsInRequest: 8 }, [MAIL]: {} },
          accounts: {},
          primaryAccounts: { [MAIL]: 'A' },
          apiUrl: '/api',
          downloadUrl: '/d',
          uploadUrl: '/u',
          eventSourceUrl: '/e',
          state: '1',
          username: 'u',
        })
      requests++
      body = JSON.parse(String(init?.body))
      const [m, q, g] = (body as NonNullable<typeof body>).methodCalls
      return Response.json({
        methodResponses: [
          ['Mailbox/get', { list: [{ id: 'I', role: 'inbox' }] }, m?.[2]],
          ['Email/query', { ids: ['e2', 'e1'] }, q?.[2]],
          ['Email/get', { list: [email('e1', 1), email('e2', 2)] }, g?.[2]],
        ],
      })
    },
  })
  const got = await fetchNewMail(c, AbortSignal.timeout(5000))
  assert.equal(requests, 1)
  assert.deepEqual(
    got.emails.map((e) => e.id),
    ['e2', 'e1'],
  )
  assert.deepEqual(got.mailboxes, [{ id: 'I', role: 'inbox' }])
  const [m, q, g] = body?.methodCalls ?? []
  assert.deepEqual(m?.slice(0, 2), ['Mailbox/get', { accountId: 'A', ids: null, properties: ['role'] }])
  assert.equal(q?.[0], 'Email/query')
  assert.deepEqual(q?.[1].sort, [{ property: 'receivedAt', isAscending: false }])
  assert.deepEqual(q?.[1].filter, {
    operator: 'AND',
    conditions: [{ notKeyword: '$seen' }, { notKeyword: '$draft' }],
  })
  assert.equal(g?.[0], 'Email/get')
  assert.deepEqual(g?.[1]['#ids'], { resultOf: q?.[2], name: 'Email/query', path: '/ids' })
  assert.deepEqual(g?.[1].properties, ['id', 'from', 'subject', 'preview', 'receivedAt', 'keywords', 'mailboxIds'])
})

function email(id: string, minute: number, o: Partial<PushEmail> = {}): PushEmail {
  return {
    id,
    from: [{ name: `Sender ${id}`, email: `${id}@example.com` }],
    subject: `Subject ${id}`,
    preview: `Preview of ${id}`,
    receivedAt: `2026-12-15T10:${String(minute).padStart(2, '0')}:00Z`,
    keywords: {},
    mailboxIds: { I: true },
    ...o,
  }
}

const BOXES: NewMail['mailboxes'] = [
  { id: 'I', role: 'inbox' },
  { id: 'L', role: null },
  { id: 'J', role: 'junk' },
  { id: 'T', role: 'trash' },
  { id: 'S', role: 'sent' },
  { id: 'D', role: 'drafts' },
]
const APP = 'https://mail.example/webmail/'

test('newMailNotice: one new message names the sender, the subject and the start of the preview', () => {
  const long = `${'word '.repeat(40)}end`
  const r = newMailNotice(
    { mailboxes: BOXES, emails: [email('e2', 2, { preview: long }), email('e1', 1)] },
    { id: 'e1', receivedAt: '2026-12-15T10:01:00Z' },
    APP,
    'A',
  )
  assert.deepEqual(r.mark, { id: 'e2', receivedAt: '2026-12-15T10:02:00Z' })
  // the Web Notifications API has no subtitle: the subject joins the sender in the title
  assert.equal(r.notice?.title, 'Sender e2: Subject e2')
  assert.equal(r.notice?.tag, 'new-mail:A')
  assert.equal(r.notice?.count, 1)
  assert.deepEqual(r.notice?.lines, ['Sender e2: Subject e2'])
  assert.equal(r.notice?.url, `${APP}#/mailbox/I/thread/e2`)
  assert.equal(r.notice?.body, `${'word '.repeat(24).trimEnd()}…`)
})

test('newMailNotice: several new messages are counted, newest first, three lines at most', () => {
  const emails = [email('e4', 4), email('e3', 3), email('e2', 2), email('e1', 1), email('e0', 0)]
  const r = newMailNotice({ mailboxes: BOXES, emails }, { id: 'e0', receivedAt: '2026-12-15T10:00:00Z' }, APP, 'A')
  assert.deepEqual(r.notice, {
    title: '4 new messages',
    body: 'Sender e4: Subject e4\nSender e3: Subject e3\nSender e2: Subject e2',
    tag: 'new-mail:A',
    url: `${APP}#/`,
    count: 4,
    lines: ['Sender e4: Subject e4', 'Sender e3: Subject e3', 'Sender e2: Subject e2'],
  })
  assert.deepEqual(r.mark, { id: 'e4', receivedAt: '2026-12-15T10:04:00Z' })
})

test('newMailNotice: the first push after subscribing shows only the newest message', () => {
  const r = newMailNotice({ mailboxes: BOXES, emails: [email('e2', 2), email('e1', 1)] }, null, APP, 'A')
  assert.equal(r.notice?.title, 'Sender e2: Subject e2')
  assert.deepEqual(r.mark, { id: 'e2', receivedAt: '2026-12-15T10:02:00Z' })
})

test('newMailNotice: skips read mail and mail only in Junk, Trash, Sent or Drafts; opens the folder Sieve filed to', () => {
  const emails = [
    email('seen', 9, { keywords: { $seen: true } }),
    email('junk', 8, { mailboxIds: { J: true } }),
    email('trash', 7, { mailboxIds: { T: true } }),
    email('sent', 6, { mailboxIds: { S: true } }),
    email('draft', 5, { mailboxIds: { D: true } }),
    email('filed', 4, { mailboxIds: { J: true, L: true } }),
  ]
  const r = newMailNotice({ mailboxes: BOXES, emails }, { id: 'old', receivedAt: '2026-12-15T09:00:00Z' }, APP, 'A')
  assert.deepEqual(r.notice?.lines, ['Sender filed: Subject filed'])
  assert.equal(r.notice?.url, `${APP}#/mailbox/L/thread/filed`)
})

test('newMailNotice: nothing new keeps the mark and shows nothing', () => {
  const mark = { id: 'e2', receivedAt: '2026-12-15T10:02:00Z' }
  assert.deepEqual(newMailNotice({ mailboxes: BOXES, emails: [email('e2', 2), email('e1', 1)] }, mark, APP, 'A'), {
    notice: null,
    mark,
  })
  assert.deepEqual(newMailNotice({ mailboxes: BOXES, emails: [] }, null, APP, 'A'), { notice: null, mark: null })
  // the marked message was read meanwhile: older and same-time mail is not new
  assert.deepEqual(newMailNotice({ mailboxes: BOXES, emails: [email('same', 2), email('e1', 1)] }, mark, APP, 'A'), {
    notice: null,
    mark,
  })
})

test('newMailNotice: a message at the marked time listed before the mark is new', () => {
  const mark = { id: 'e2', receivedAt: '2026-12-15T10:02:00Z' }
  const r = newMailNotice({ mailboxes: BOXES, emails: [email('same', 2), email('e2', 2)] }, mark, APP, 'A')
  assert.equal(r.notice?.title, 'Sender same: Subject same')
})

test('newMailNotice: plain text without control characters, and fallbacks for missing parts', () => {
  const r = newMailNotice(
    {
      mailboxes: BOXES,
      emails: [
        email('e1', 1, {
          from: [{ name: ' Eve\u0000\u202e  Evil\n', email: 'eve@example.com' }],
          subject: 'Hi\r\nBcc: x <b>',
          preview: 'line\u0007one\ttwo',
        }),
      ],
    },
    null,
    APP,
    'A',
  )
  assert.equal(r.notice?.title, 'Eve Evil: Hi Bcc: x <b>')
  assert.equal(r.notice?.body, 'line one two')
  const bare = newMailNotice(
    {
      mailboxes: BOXES,
      emails: [email('e1', 1, { from: [{ name: null, email: 'a@example.com' }], subject: null, preview: '' })],
    },
    null,
    APP,
    'A',
  )
  assert.equal(bare.notice?.title, 'a@example.com: (no subject)')
  assert.equal(bare.notice?.body, '')
  const none = newMailNotice({ mailboxes: BOXES, emails: [email('e1', 1, { from: null })] }, null, APP, 'A')
  assert.match(none.notice?.title ?? '', /^Unknown sender: /)
})

const GENERIC = {
  kind: 'notify',
  title: 'New mail',
  body: 'You have new messages',
  tag: 'new-mail',
  url: `${APP}#/`,
  count: 0,
  lines: [],
} as const

/**
 * Each account's mail as the worker's lookup would find it, the marks it keeps, and the notifications on display by
 * tag; 'fail': the lookup throws.
 */
function pushIo(found: Readonly<Record<Id, { mail: NewMail; name: string | null } | 'fail'>>) {
  const kept = new Map<Id, PushMark>()
  const displayed = new Map<string, MailNotice>()
  const io = {
    lookUp: async (account: Id) => {
      const f = found[account]
      if (f === 'fail') throw new Error('offline')
      return f === undefined ? null : { ...f, mark: kept.get(account) ?? null }
    },
    keep: async (account: Id, mark: PushMark) => {
      kept.set(account, mark)
    },
    shown: async (tag: string) => displayed.get(tag) ?? null,
  }
  /** A push for `accounts`, its notices shown as the service worker shows them. */
  const push = async (...accounts: Id[]): Promise<MailNotice[]> => {
    const notices = await pushNotices({ ...GENERIC, accounts }, io, APP)
    for (const n of notices) displayed.set(n.tag, n)
    return notices
  }
  return { kept, displayed, io, push }
}

test('pushNotices: a burst of pushes for mail the first lookup already saw shows that notice again, same tag', async () => {
  const mail = { mailboxes: BOXES, emails: [email('e2', 2), email('e1', 1)] }
  const { io, kept } = pushIo({ A: { mail, name: null } })
  kept.set('A', { id: 'e0', receivedAt: '2026-12-15T10:00:00Z' })
  const first = await pushNotices({ ...GENERIC, accounts: ['A'] }, io, APP)
  assert.equal(first.length, 1)
  assert.equal(first[0]?.title, '2 new messages')
  assert.deepEqual(await pushNotices({ ...GENERIC, accounts: ['A'] }, io, APP), first)

  const single = pushIo({ A: { mail: { mailboxes: BOXES, emails: [email('e1', 1)] }, name: null } })
  const [shown] = await pushNotices({ ...GENERIC, accounts: ['A'] }, single.io, APP)
  assert.equal(shown?.tag, 'new-mail:A')
  assert.deepEqual(await pushNotices({ ...GENERIC, accounts: ['A'] }, single.io, APP), [shown])
})

test('pushNotices: the generic notice, tagged new-mail, when the lookup fails or there is nothing to show again', async () => {
  const mail = { mailboxes: BOXES, emails: [email('e1', 1)] }
  const generic = {
    title: 'New mail',
    body: 'You have new messages',
    tag: 'new-mail',
    url: `${APP}#/`,
    count: 0,
    lines: [],
  }
  const failing = pushIo({ A: 'fail' })
  assert.deepEqual(await pushNotices({ ...GENERIC, accounts: ['A'] }, failing.io, APP), [generic])
  const empty = pushIo({ A: { mail: { mailboxes: BOXES, emails: [] }, name: null } })
  assert.deepEqual(await pushNotices({ ...GENERIC, accounts: ['A'] }, empty.io, APP), [generic])
  const notMine = pushIo({})
  assert.deepEqual(await pushNotices({ ...GENERIC, accounts: ['X'] }, notMine.io, APP), [generic])
  // a mark kept before notices were kept with it
  const old = pushIo({ A: { mail, name: null } })
  old.kept.set('A', { id: 'e1', receivedAt: '2026-12-15T10:01:00Z' })
  assert.deepEqual(await pushNotices({ ...GENERIC, accounts: ['A'] }, old.io, APP), [generic])
  // one account failed: its new mail is unknown, so the stored notice of the other would mislead
  const partly = pushIo({ A: { mail, name: null }, B: 'fail' })
  await pushNotices({ ...GENERIC, accounts: ['A'] }, partly.io, APP)
  assert.deepEqual(await pushNotices({ ...GENERIC, accounts: ['A', 'B'] }, partly.io, APP), [generic])
})

test('pushNotices: new mail in another account names the account in the title', async () => {
  const { io, kept } = pushIo({
    A: { mail: { mailboxes: BOXES, emails: [email('a1', 1)] }, name: null },
    B: { mail: { mailboxes: BOXES, emails: [email('b1', 2)] }, name: 'Support' },
  })
  const [support] = await pushNotices({ ...GENERIC, accounts: ['B'] }, io, APP)
  assert.equal(support?.title, 'Support: Sender b1: Subject b1')
  assert.equal(support?.tag, 'new-mail:B')
  assert.deepEqual(kept.get('B')?.notice, support)
  assert.equal(kept.has('A'), false, 'marks are per account')
  assert.deepEqual(await pushNotices({ ...GENERIC, accounts: ['B'] }, io, APP), [support])
  const both = await pushNotices({ ...GENERIC, accounts: ['A', 'B'] }, io, APP)
  assert.deepEqual(
    both.map((n) => n.title),
    ['Sender a1: Subject a1'],
  )
})

/** The mail list of a burst after `n` deliveries, newest first, one message a minute. */
function burst(n: number): NewMail {
  return { mailboxes: BOXES, emails: Array.from({ length: n }, (_, i) => email(`e${n - i}`, n - i)) }
}

test('pushNotices: a burst of separate pushes merges into the notice on display', async () => {
  const found: Record<Id, { mail: NewMail; name: string | null }> = { A: { mail: burst(0), name: null } }
  const { push, displayed } = pushIo(found)
  for (let n = 1; n <= 8; n++) {
    found.A = { mail: burst(n), name: null }
    assert.equal((await push('A')).length, 1, 'iOS: a notification for every push')
  }
  assert.deepEqual(
    [...displayed.values()],
    [
      {
        title: '8 new messages',
        body: 'Sender e8: Subject e8\nSender e7: Subject e7\nSender e6: Subject e6',
        tag: 'new-mail:A',
        url: `${APP}#/`,
        count: 8,
        lines: ['Sender e8: Subject e8', 'Sender e7: Subject e7', 'Sender e6: Subject e6'],
      },
    ],
  )
  // a push with nothing new shows the merged notice again
  assert.equal((await push('A'))[0]?.title, '8 new messages')
})

test('pushNotices: after the notice is dismissed or opened, a new message shows on its own', async () => {
  const found: Record<Id, { mail: NewMail; name: string | null }> = { A: { mail: burst(0), name: null } }
  const { push, displayed } = pushIo(found)
  for (let n = 1; n <= 3; n++) {
    found.A = { mail: burst(n), name: null }
    const [notice] = await push('A')
    assert.equal(notice?.title, `Sender e${n}: Subject e${n}`)
    assert.equal(notice?.url, `${APP}#/mailbox/I/thread/e${n}`)
    displayed.clear()
  }
})

test('pushNotices: each account merges under its own tag, a shared one named in the title', async () => {
  const found: Record<Id, { mail: NewMail; name: string | null }> = {
    A: { mail: burst(0), name: null },
    B: { mail: burst(0), name: 'Support' },
  }
  const { push, displayed } = pushIo(found)
  found.A = { mail: burst(1), name: null }
  await push('A')
  found.B = { mail: burst(2), name: 'Support' }
  await push('B')
  found.B = { mail: burst(3), name: 'Support' }
  await push('B')
  assert.deepEqual(
    [...displayed.values()].map((n) => [n.tag, n.title]),
    [
      ['new-mail:A', 'Sender e1: Subject e1'],
      ['new-mail:B', 'Support: 2 new messages'],
    ],
  )
})

test('openNotice posts the url to an open window of the app and focuses it', async () => {
  const log: string[] = []
  const win = (url: string): AppWindow => ({
    url,
    focus: async () => log.push(`focus ${url}`),
    postMessage: (m) => log.push(`${url} <- ${JSON.stringify(m)}`),
  })
  const target = `${APP}#/mailbox/I/thread/e1`
  await openNotice(target, APP, {
    matchAll: async () => [win('https://mail.example/admin/'), win(`${APP}#/`)],
    openWindow: async () => assert.fail('a window is open'),
  })
  assert.deepEqual(log, [`${APP}#/ <- {"type":"open-notice","url":"${target}"}`, `focus ${APP}#/`])
})

test('openNotice opens a window without one open; iOS may start the app at its start URL, which is told too', async () => {
  const log: string[] = []
  const win = (url: string): AppWindow => ({
    url,
    focus: async () => log.push('focus'),
    postMessage: (m) => log.push(`${url} <- ${(m as { url: string }).url}`),
  })
  const target = `${APP}#/mailbox/I/thread/e1`
  await openNotice(target, APP, { matchAll: async () => [], openWindow: async (url) => win(url) })
  assert.deepEqual(log.splice(0), [`${target} <- ${target}`])

  let started: AppWindow[] = []
  await openNotice(target, APP, {
    matchAll: async () => started,
    openWindow: async () => {
      started = [win(APP)]
      return null
    },
  })
  assert.deepEqual(log.splice(0), [`${APP} <- ${target}`])
  await openNotice(target, APP, { matchAll: async () => [], openWindow: async () => Promise.reject(new TypeError()) })
  assert.deepEqual(log, [])
})

test('noticeUrl: the page follows only open-notice messages for its own app', () => {
  const url = `${APP}#/mailbox/I/thread/e1`
  assert.equal(noticeUrl({ type: 'open-notice', url }, APP), url)
  assert.equal(noticeUrl({ type: 'open-notice', url: 'https://evil.example/' }, APP), null)
  assert.equal(noticeUrl({ type: 'push-verify', id: 'P1', code: 'c' }, APP), null)
  assert.equal(noticeUrl({ type: 'open-notice', url: 7 }, APP), null)
  assert.equal(noticeUrl(null, APP), null)
})

test('needsHomeScreen: iPhone and iPad Safari outside a home-screen web app', () => {
  const iphone =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1'
  const ipad =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15'
  const tab = { standalone: false, displayStandalone: false }
  assert.equal(needsHomeScreen({ userAgent: iphone, maxTouchPoints: 5, ...tab }), true)
  assert.equal(needsHomeScreen({ userAgent: ipad, maxTouchPoints: 5, ...tab }), true, 'iPadOS asks for the Mac site')
  assert.equal(needsHomeScreen({ userAgent: ipad, maxTouchPoints: 0, ...tab }), false, 'a Mac')
  assert.equal(
    needsHomeScreen({ userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/131', maxTouchPoints: 5, ...tab }),
    false,
  )
  assert.equal(
    needsHomeScreen({ userAgent: iphone, maxTouchPoints: 5, standalone: true, displayStandalone: false }),
    false,
  )
  assert.equal(
    needsHomeScreen({ userAgent: iphone, maxTouchPoints: 5, standalone: false, displayStandalone: true }),
    false,
  )
})
