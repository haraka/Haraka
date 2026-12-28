import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BadgeDevice } from '../../src/webmail/badge.ts'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import type { Id } from '../../src/webmail/jmap/types.ts'
import {
  fetchNewMail,
  handleNotify as handleNotifyIn,
  type NewMail,
  needsHomeScreen,
  newMailNotices as newNotices,
  noticeUrl,
  oneAtATime,
  openNotice,
  PUSH_TYPES,
  type AppWindow,
  type MailNotice,
  type PushEmail,
  type PushIo,
  type PushMark,
  pushAction,
  pushNotices as pushNoticesIn,
  registerPush,
  unregisterPush,
  showNotice,
  showPush,
  vapidKey,
  verifyPush,
  finishPendingVerify,
  type PendingVerify,
  type NoticeText,
} from '../../src/webmail/push.ts'
import { loadCatalogs } from 'haraka/i18n'
import { swText } from '../../src/webmail/sw.i18n.ts'

const EN = swText.in('en')
const newMailNotices = (mail: NewMail, mark: PushMark | null, app: string, account?: Id, text: NoticeText = EN) =>
  newNotices(mail, mark, app, text, account)
const pushNotices = (action: Parameters<typeof pushNoticesIn>[0], io: PushIo, app: string, text: NoticeText = EN) =>
  pushNoticesIn(action, io, app, text)
const handleNotify = (
  action: Parameters<typeof handleNotifyIn>[0],
  open: Parameters<typeof handleNotifyIn>[1],
  board: Parameters<typeof handleNotifyIn>[2],
  device: BadgeDevice,
  app: string,
  text: NoticeText = EN,
) => handleNotifyIn(action, open, board, device, app, text)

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
          { id: 'P1', deviceClientId: 'dev1', verificationCode: 'v', expires: FAR, types: PUSH_TYPES },
          { id: 'P2', deviceClientId: 'dev1', verificationCode: 'v', expires: FAR, types: ['Email'] },
          { id: 'P3', deviceClientId: 'other', verificationCode: 'v', expires: FAR, types: PUSH_TYPES },
        ],
      },
      { created: { p: { id: 'P4' } }, destroyed: ['P1', 'P2'] },
    ],
    {},
    seen,
  )
  const known = { id: 'P1', endpoint: 'https://push.example/old' }
  assert.deepEqual(await registerPush(c, SUB, 'dev1', known, NOW), {
    registration: { id: 'P4', endpoint: SUB.endpoint, at: NOW },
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
          types: PUSH_TYPES,
        },
      },
      destroy: ['P1', 'P2'],
    },
    'c2',
  ])
})

test('unregisterPush destroys every subscription of the device and no other', async () => {
  const seen: unknown[] = []
  const c = client(
    [
      {
        list: [
          { id: 'P1', deviceClientId: 'dev1' },
          { id: 'P2', deviceClientId: 'dev1' },
          { id: 'P3', deviceClientId: 'other' },
        ],
      },
      { destroyed: ['P1', 'P2'] },
    ],
    {},
    seen,
  )
  await unregisterPush(c, 'dev1')
  assert.deepEqual(seen[1], ['PushSubscription/set', { destroy: ['P1', 'P2'] }, 'c2'])
})

test('unregisterPush asks for nothing when the device has none, and throws what the server refuses', async () => {
  const seen: unknown[] = []
  await unregisterPush(client([{ list: [{ id: 'P3', deviceClientId: 'other' }] }], {}, seen), 'dev1')
  assert.equal(seen.length, 1)
  const refused = client([
    { list: [{ id: 'P1', deviceClientId: 'dev1' }] },
    { notDestroyed: { P1: { type: 'serverFail', description: 'store down' } } },
  ])
  await assert.rejects(unregisterPush(refused, 'dev1'), /store down/)
})

test('registerPush keeps the subscription it made for the same endpoint', async () => {
  const seen: unknown[] = []
  const P1 = { id: 'P1', deviceClientId: 'dev1', verificationCode: 'v', expires: FAR, types: PUSH_TYPES }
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
      { list: [{ id: 'P1', deviceClientId: 'dev1', verificationCode: 'v', expires: soon, types: PUSH_TYPES }] },
      { updated: { P1: { expires: FAR } } },
    ],
    {},
    seen,
  )
  const known = { id: 'P1', endpoint: SUB.endpoint }
  await registerPush(c, SUB, 'dev1', known, NOW)
  assert.deepEqual(seen[1], ['PushSubscription/set', { update: { P1: { types: PUSH_TYPES } } }, 'c2'])
  await registerPush(c, SUB, 'dev1', known, NOW)
  assert.deepEqual(seen[3], ['PushSubscription/set', { update: { P1: { expires: null } } }, 'c4'])
})

test('registerPush adds the CalendarAlert type to a subscription made before it existed', async () => {
  const seen: unknown[] = []
  const old = { id: 'P1', deviceClientId: 'dev1', verificationCode: 'v', expires: FAR, types: ['EmailDelivery'] }
  const c = client([{ list: [old] }, { updated: { P1: null } }], {}, seen)
  const known = { id: 'P1', endpoint: SUB.endpoint }
  assert.deepEqual(await registerPush(c, SUB, 'dev1', known, NOW), { registration: known, created: false })
  assert.deepEqual(seen[1], [
    'PushSubscription/set',
    { update: { P1: { types: ['EmailDelivery', 'CalendarAlert'] } } },
    'c2',
  ])
})

test('registerPush makes a new subscription when the known one is gone or unverified, or none is known', async () => {
  const unverified = {
    id: 'P1',
    deviceClientId: 'dev1',
    verificationCode: null,
    expires: FAR,
    types: PUSH_TYPES,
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
    assert.deepEqual(got, { registration: { id: 'P9', endpoint: SUB.endpoint, at: NOW }, created: true }, what)
    const set = (seen[1] as [string, { destroy?: Id[] }])[1]
    assert.deepEqual(set.destroy ?? [], list.length ? ['P1'] : [], what)
  }
})

test('registerPush keeps a subscription still waiting for its verification push instead of replacing it', async () => {
  const seen: unknown[] = []
  const unverified = { id: 'P1', deviceClientId: 'dev1', verificationCode: null, expires: FAR, types: PUSH_TYPES }
  const known = { id: 'P1', endpoint: SUB.endpoint, at: NOW - 60_000 }
  const c = client([{ list: [unverified] }, { list: [unverified] }, { created: { p: { id: 'P2' } } }], {}, seen)
  assert.deepEqual(await registerPush(c, SUB, 'dev1', known, NOW), { registration: known, created: true })
  assert.equal(seen.length, 1, 'no destroy and no new subscription: the verification push is still on its way')
  const stale = { ...known, at: NOW - 11 * 60_000 }
  const again = await registerPush(c, SUB, 'dev1', stale, NOW)
  assert.deepEqual(again, { registration: { id: 'P2', endpoint: SUB.endpoint, at: NOW }, created: true })
  assert.deepEqual((seen[2] as [string, { destroy?: Id[] }])[1].destroy, ['P1'])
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

test('finishPendingVerify completes the verification the worker kept, once, and ignores an old or absent one', async () => {
  const seen: unknown[] = []
  const c = client(
    [{ updated: { P1: null } }, { notUpdated: { P1: { type: 'invalidProperties', description: 'bad code' } } }],
    {},
    seen,
  )
  let kept: PendingVerify | null = { id: 'P1', code: '123', at: NOW - 1000 }
  const store = {
    read: async () => kept,
    clear: async () => {
      kept = null
    },
  }
  assert.equal(await finishPendingVerify(c, store, NOW), true)
  assert.deepEqual((seen[0] as [string, { update: unknown }])[1].update, { P1: { verificationCode: '123' } })
  assert.equal(kept, null, 'kept until used once')
  assert.equal(await finishPendingVerify(c, store, NOW), false, 'nothing kept')
  kept = { id: 'P1', code: '123', at: NOW - 11 * 60_000 }
  assert.equal(await finishPendingVerify(c, store, NOW), false, 'too old')
  assert.equal(seen.length, 1)
  kept = { id: 'P1', code: 'x', at: NOW }
  await assert.rejects(finishPendingVerify(c, store, NOW), /bad code/)
  assert.equal(kept, null, 'a refused code is not tried again')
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
      tag: 'new-mail',
      url: '/webmail/#/',
      accounts: ['A', 'B'],
    },
  )
  assert.deepEqual(
    pushAction(
      '{"@type":"CalendarAlert","title":"Standup","body":"Starts in 10 minutes","tag":"alert-E1-a1","url":"#/calendar/day/2030-01-01"}',
      '/webmail/',
    ),
    {
      kind: 'alert',
      title: 'Standup',
      body: 'Starts in 10 minutes',
      tag: 'alert-E1-a1',
      url: '/webmail/#/calendar/day/2030-01-01',
    },
  )
  for (const bad of [
    '{"@type":"CalendarAlert","body":"b","tag":"t","url":"#/calendar/day"}',
    '{"@type":"CalendarAlert","title":"t","body":"b","tag":"t","url":"https://evil.example/"}',
    '{"@type":"CalendarAlert","title":"t","body":"b","tag":"t"}',
  ])
    assert.equal(pushAction(bad, '/webmail/'), null, bad)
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
          ['Mailbox/get', { list: [{ id: 'I', role: 'inbox', unreadEmails: 2 }] }, m?.[2]],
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
  assert.deepEqual(got.mailboxes, [{ id: 'I', role: 'inbox', unreadEmails: 2 }])
  const [m, q, g] = body?.methodCalls ?? []
  assert.deepEqual(m?.slice(0, 2), ['Mailbox/get', { accountId: 'A', ids: null, properties: ['role', 'unreadEmails'] }])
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
  { id: 'I', role: 'inbox', unreadEmails: 0 },
  { id: 'L', role: null, unreadEmails: 0 },
  { id: 'J', role: 'junk', unreadEmails: 0 },
  { id: 'T', role: 'trash', unreadEmails: 0 },
  { id: 'S', role: 'sent', unreadEmails: 0 },
  { id: 'D', role: 'drafts', unreadEmails: 0 },
]
const APP = 'https://mail.example/webmail/'

test('newMailNotices: one new message names the sender, the subject and the start of the preview', () => {
  const long = `${'word '.repeat(40)}end`
  const r = newMailNotices(
    { mailboxes: BOXES, emails: [email('e2', 2, { preview: long }), email('e1', 1)] },
    { id: 'e1', receivedAt: '2026-12-15T10:01:00Z' },
    APP,
  )
  assert.deepEqual(r.mark, { id: 'e2', receivedAt: '2026-12-15T10:02:00Z' })
  assert.deepEqual(r.notices, [
    {
      // the Web Notifications API has no subtitle: the subject joins the sender in the title
      title: 'Sender e2: Subject e2',
      body: `${'word '.repeat(24).trimEnd()}…`,
      tag: 'e2',
      url: `${APP}#/mailbox/I/thread/e2`,
    },
  ])
})

test('newMailNotices: one notice per new message, oldest first so the newest shows on top', () => {
  const emails = [email('e3', 3), email('e2', 2), email('e1', 1), email('e0', 0)]
  const r = newMailNotices({ mailboxes: BOXES, emails }, { id: 'e0', receivedAt: '2026-12-15T10:00:00Z' }, APP)
  assert.deepEqual(
    r.notices.map((n) => [n.tag, n.title, n.url]),
    [
      ['e1', 'Sender e1: Subject e1', `${APP}#/mailbox/I/thread/e1`],
      ['e2', 'Sender e2: Subject e2', `${APP}#/mailbox/I/thread/e2`],
      ['e3', 'Sender e3: Subject e3', `${APP}#/mailbox/I/thread/e3`],
    ],
  )
  assert.deepEqual(r.mark, { id: 'e3', receivedAt: '2026-12-15T10:03:00Z' })
})

test('newMailNotices: the first push after subscribing shows only the newest message', () => {
  const r = newMailNotices({ mailboxes: BOXES, emails: [email('e2', 2), email('e1', 1)] }, null, APP)
  assert.deepEqual(
    r.notices.map((n) => n.title),
    ['Sender e2: Subject e2'],
  )
  assert.deepEqual(r.mark, { id: 'e2', receivedAt: '2026-12-15T10:02:00Z' })
})

test('newMailNotices: only unread mail in the Inbox, opened in the Inbox', () => {
  const emails = [
    email('seen', 9, { keywords: { $seen: true } }),
    email('junk', 8, { mailboxIds: { J: true } }),
    email('filed', 7, { mailboxIds: { L: true } }),
    email('sent', 6, { mailboxIds: { S: true } }),
    email('both', 5, { mailboxIds: { L: true, I: true } }),
  ]
  const old = { id: 'old', receivedAt: '2026-12-15T09:00:00Z' }
  const r = newMailNotices({ mailboxes: BOXES, emails }, old, APP)
  assert.deepEqual(
    r.notices.map((n) => [n.title, n.url]),
    [['Sender both: Subject both', `${APP}#/mailbox/I/thread/both`]],
  )
  const noInbox = BOXES.filter((m) => m.role !== 'inbox')
  assert.deepEqual(newMailNotices({ mailboxes: noInbox, emails }, old, APP), { notices: [], mark: old })
})

test('newMailNotices: a message in a shared account opens in that account', () => {
  const r = newMailNotices({ mailboxes: BOXES, emails: [email('e1', 1)] }, null, APP, 'B')
  assert.equal(r.notices[0]?.url, `${APP}#/account/B/mailbox/I/thread/e1`)
})

test('newMailNotices: nothing new keeps the mark and shows nothing', () => {
  const mark = { id: 'e2', receivedAt: '2026-12-15T10:02:00Z' }
  assert.deepEqual(newMailNotices({ mailboxes: BOXES, emails: [email('e2', 2), email('e1', 1)] }, mark, APP), {
    notices: [],
    mark,
  })
  assert.deepEqual(newMailNotices({ mailboxes: BOXES, emails: [] }, null, APP), { notices: [], mark: null })
  // the marked message was read meanwhile: older and same-time mail is not new
  assert.deepEqual(newMailNotices({ mailboxes: BOXES, emails: [email('same', 2), email('e1', 1)] }, mark, APP), {
    notices: [],
    mark,
  })
})

test('newMailNotices: a message at the marked time listed before the mark is new', () => {
  const mark = { id: 'e2', receivedAt: '2026-12-15T10:02:00Z' }
  const r = newMailNotices({ mailboxes: BOXES, emails: [email('same', 2), email('e2', 2)] }, mark, APP)
  assert.equal(r.notices[0]?.title, 'Sender same: Subject same')
})

test('newMailNotices: plain text without control characters, and fallbacks for missing parts', () => {
  const r = newMailNotices(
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
  )
  assert.equal(r.notices[0]?.title, 'Eve Evil: Hi Bcc: x <b>')
  assert.equal(r.notices[0]?.body, 'line one two')
  const bare = newMailNotices(
    {
      mailboxes: BOXES,
      emails: [email('e1', 1, { from: [{ name: null, email: 'a@example.com' }], subject: null, preview: '' })],
    },
    null,
    APP,
  )
  assert.equal(bare.notices[0]?.title, 'a@example.com: (no subject)')
  assert.equal(bare.notices[0]?.body, '')
  const none = newMailNotices({ mailboxes: BOXES, emails: [email('e1', 1, { from: null })] }, null, APP)
  assert.match(none.notices[0]?.title ?? '', /^Unknown sender: /)
})

const GENERIC = {
  kind: 'notify',
  tag: 'new-mail',
  url: `${APP}#/`,
} as const

/** A notification board as iOS keeps it: showNotification adds one even under a tag on display. */
function board() {
  const all: { notice: MailNotice; open: boolean; close(): void }[] = []
  const reg = {
    getNotifications: async ({ tag }: { tag: string }) => all.filter((n) => n.open && n.notice.tag === tag),
    showNotification: async (_title: string, options: { data: MailNotice }) => {
      const n = { notice: options.data, open: true, close: () => (n.open = false) }
      all.push(n)
    },
  }
  return {
    reg,
    onDisplay: () => all.filter((n) => n.open).map((n) => n.notice),
    /** Every notice shown, also the closed ones. */
    shown: () => all.map((n) => n.notice),
  }
}

type Found = Record<Id, { mail: NewMail; name: string | null } | 'fail'>

/** Each account's mail as the worker's lookup finds it ('fail': the lookup throws), and the marks it keeps. */
function pushIo(found: Found) {
  const kept = new Map<Id, PushMark>()
  const io = {
    lookUp: async (account: Id) => {
      const f = found[account]
      if (f === 'fail') throw new Error('offline')
      return f === undefined ? null : { ...f, mark: kept.get(account) ?? null }
    },
    keep: async (account: Id, mark: PushMark) => {
      kept.set(account, mark)
    },
  }
  const shown = board()
  /** A push for `accounts`, its notices shown as the service worker shows them. */
  const push = async (...accounts: Id[]): Promise<MailNotice[]> => {
    const notices = await pushNotices({ ...GENERIC, accounts }, io, APP)
    await showPush(shown.reg, notices)
    return notices
  }
  return { kept, io, push, onDisplay: shown.onDisplay, shown: shown.shown }
}

/** The mail list after `n` deliveries, newest first, one message a minute. */
function burst(n: number): NewMail {
  return { mailboxes: BOXES, emails: Array.from({ length: n }, (_, i) => email(`e${n - i}`, n - i)) }
}

test('pushNotices: five pushes with one new message each show five notices', async () => {
  const found: Found = { A: { mail: burst(0), name: null } }
  const { push, onDisplay } = pushIo(found)
  for (let n = 1; n <= 5; n++) {
    found.A = { mail: burst(n), name: null }
    assert.equal((await push('A')).length, 1)
  }
  assert.deepEqual(
    onDisplay().map((n) => [n.tag, n.title, n.url]),
    [1, 2, 3, 4, 5].map((i) => [`e${i}`, `Sender e${i}: Subject e${i}`, `${APP}#/mailbox/I/thread/e${i}`]),
  )
})

test('pushNotices: a push finding three new messages shows three notices, oldest first', async () => {
  const found: Found = { A: { mail: burst(1), name: null } }
  const { push, onDisplay } = pushIo(found)
  await push('A')
  found.A = { mail: burst(4), name: null }
  assert.deepEqual(
    (await push('A')).map((n) => n.tag),
    ['e2', 'e3', 'e4'],
  )
  assert.deepEqual(
    onDisplay().map((n) => n.tag),
    ['e1', 'e2', 'e3', 'e4'],
  )
})

test('pushNotices: a push with nothing new shows nothing, never a notice for deleted or read mail', async () => {
  const found: Found = { A: { mail: burst(2), name: null } }
  const { push, onDisplay, shown } = pushIo(found)
  const [last] = await push('A')
  // the user deleted e2 and read e1; mail filed outside the Inbox is nothing new
  found.A = {
    mail: { mailboxes: BOXES, emails: [email('e3', 3, { mailboxIds: { L: true } })] },
    name: null,
  }
  assert.deepEqual(await push('A'), [])
  found.A = { mail: { mailboxes: BOXES, emails: [] }, name: null }
  assert.deepEqual(await push('A'), [])
  assert.deepEqual(onDisplay(), [last])
  assert.equal(shown().length, 1)
})

test('pushNotices: nothing new for an empty Inbox or a mark kept by an earlier worker', async () => {
  const mail = { mailboxes: BOXES, emails: [email('e1', 1)] }
  const empty = pushIo({ A: { mail: { mailboxes: BOXES, emails: [] }, name: null } })
  assert.deepEqual(await empty.push('A'), [])
  const old = pushIo({ A: { mail, name: null } })
  old.kept.set('A', { id: 'e1', receivedAt: '2026-12-15T10:01:00Z' })
  assert.deepEqual(await old.push('A'), [])
  assert.deepEqual(old.onDisplay(), [])
})

test('pushNotices: the generic notice, tagged new-mail, when a lookup fails or the account is unreadable', async () => {
  const mail = { mailboxes: BOXES, emails: [email('e1', 1)] }
  const generic = { title: 'New mail', body: 'You have new messages', tag: 'new-mail', url: `${APP}#/` }
  const failing = pushIo({ A: 'fail' })
  assert.deepEqual(await failing.push('A'), [generic])
  assert.deepEqual(failing.onDisplay(), [generic])
  const notMine = pushIo({})
  assert.deepEqual(await notMine.push('X'), [generic])
  // one account failed: its new mail is unknown
  const partly = pushIo({ A: { mail, name: null }, B: 'fail' })
  await partly.push('A')
  assert.deepEqual(await partly.push('A', 'B'), [generic])
})

test('pushNotices: new mail in another account names the account in the title', async () => {
  const { io, kept, push } = pushIo({
    A: { mail: { mailboxes: BOXES, emails: [email('a1', 1)] }, name: null },
    B: { mail: { mailboxes: BOXES, emails: [email('b1', 2)] }, name: 'Support' },
  })
  const [support] = await push('B')
  assert.deepEqual(support, {
    title: 'Support: Sender b1: Subject b1',
    body: 'Preview of b1',
    tag: 'b1',
    url: `${APP}#/account/B/mailbox/I/thread/b1`,
  })
  assert.deepEqual(kept.get('B'), { id: 'b1', receivedAt: '2026-12-15T10:02:00Z' })
  assert.equal(kept.has('A'), false, 'marks are per account')
  assert.deepEqual(await pushNotices({ ...GENERIC, accounts: ['B'] }, io, APP), [])
  assert.deepEqual(
    (await push('A', 'B')).map((n) => n.title),
    ['Sender a1: Subject a1'],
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

test('showNotice closes the notice on display under its tag, then shows the new one', async () => {
  const { reg, onDisplay } = board()
  const notice = (title: string, tag = 'e1'): MailNotice => ({ title, body: '', tag, url: 'u' })
  await showNotice(reg, notice('first'))
  await showNotice(reg, notice('again'))
  await showNotice(reg, notice('again'))
  await showNotice(reg, notice('other', 'e2'))
  assert.deepEqual(
    onDisplay().map((n) => n.title),
    ['again', 'other'],
  )
})

test("a pushed calendar alert replaces the page's notification under the same tag", async () => {
  const { reg, onDisplay } = board()
  // the page shows the alert from the event source first, the server's push follows with the same tag
  await showNotice(reg, { title: 'Standup', body: 'Mon 9:00 AM', tag: 'alert-E1-a1', url: 'u' })
  const action = pushAction(
    '{"@type":"CalendarAlert","title":"Standup","body":"Starts in 10 minutes","tag":"alert-E1-a1","url":"#/calendar/day/2030-01-01"}',
    '/webmail/',
  )
  assert.equal(action?.kind, 'alert')
  const { title, body, tag, url } = action as Extract<typeof action, { kind: 'alert' }>
  await showNotice(reg, { title, body, tag, url })
  assert.deepEqual(
    onDisplay().map((n) => [n.title, n.body]),
    [['Standup', 'Starts in 10 minutes']],
  )
})

test('showNotice still shows when closing the old notice fails', async () => {
  const titles: string[] = []
  const reg = {
    getNotifications: async () => {
      throw new Error('not supported')
    },
    showNotification: async (title: string) => {
      titles.push(title)
    },
  }
  await showNotice(reg, { title: 'x', body: '', tag: 't', url: 'u' })
  assert.deepEqual(titles, ['x'])
})

/** The mail list with `unread` unread emails in the Inbox and `junk` in Junk. */
function withUnread(unread: number, junk = 0): NewMail {
  const mail = burst(1)
  return {
    ...mail,
    mailboxes: mail.mailboxes.map((m) =>
      m.role === 'inbox' ? { ...m, unreadEmails: unread } : m.role === 'junk' ? { ...m, unreadEmails: junk } : m,
    ),
  }
}

/** The app icon of a device: what `setAppBadge` and `clearAppBadge` left on it, and every call in order. */
function icon(opts: { supported?: boolean; enabled?: boolean; rejects?: boolean; before?: number } = {}) {
  const calls: string[] = []
  const d: BadgeDevice & { value: number; calls: string[] } = {
    value: opts.before ?? 0,
    calls,
    supported: opts.supported ?? true,
    enabled: async () => opts.enabled ?? true,
    set: async (count) => {
      calls.push(`set ${count}`)
      if (opts.rejects) throw new DOMException('no permission', 'NotAllowedError')
      d.value = count
    },
    clear: async () => {
      calls.push('clear')
      if (opts.rejects) throw new DOMException('no permission', 'NotAllowedError')
      d.value = 0
    },
  }
  return d
}

/** A push for account A handled as the service worker does: `open` makes its lookup, which finds `found`. */
async function notify(found: Found | 'no session', device: BadgeDevice, accounts: Id[] = ['A']) {
  const shown = board()
  const { io } = pushIo(found === 'no session' ? {} : found)
  const open = async (): Promise<PushIo> => {
    if (found === 'no session') throw new Error('signed out')
    return io
  }
  await handleNotify({ ...GENERIC, accounts }, open, shown.reg, device, APP)
  return shown
}

test('handleNotify: the badge shows the unread emails of the Inbox after the notification', async () => {
  const d = icon({ before: 1 })
  const shown = await notify({ A: { mail: withUnread(5, 40), name: null } }, d)
  assert.equal(shown.onDisplay().length, 1)
  assert.equal(d.value, 5)
})

test('handleNotify: the notification is shown before the badge is touched', async () => {
  const d = icon()
  const order: string[] = []
  const shown = board()
  const reg = {
    ...shown.reg,
    showNotification: async (title: string, options: Parameters<typeof shown.reg.showNotification>[1]) => {
      order.push('notice')
      await shown.reg.showNotification(title, options)
    },
  }
  const { io } = pushIo({ A: { mail: withUnread(2), name: null } })
  const device = {
    ...d,
    set: async (n: number) => {
      order.push('badge')
      await d.set(n)
    },
  }
  await handleNotify({ ...GENERIC, accounts: ['A'] }, async () => io, reg, device, APP)
  assert.deepEqual(order, ['notice', 'badge'])
})

test('handleNotify: no unread mail clears the badge', async () => {
  const d = icon({ before: 4 })
  await notify({ A: { mail: withUnread(0), name: null } }, d)
  assert.equal(d.value, 0)
})

test('handleNotify: a failed lookup shows the generic notice and leaves the badge alone', async () => {
  const d = icon({ before: 4 })
  const shown = await notify({ A: 'fail' }, d)
  assert.deepEqual(
    shown.onDisplay().map((n) => n.title),
    ['New mail'],
  )
  assert.deepEqual(d.calls, [])
  assert.equal(d.value, 4)
})

test('handleNotify: no session in the worker shows the generic notice and leaves the badge alone', async () => {
  const d = icon({ before: 4 })
  const shown = await notify('no session', d)
  assert.deepEqual(
    shown.onDisplay().map((n) => n.title),
    ['New mail'],
  )
  assert.deepEqual(d.calls, [])
})

test('handleNotify: the setting off never sets the badge; the notification still shows', async () => {
  const d = icon({ enabled: false, before: 4 })
  const shown = await notify({ A: { mail: withUnread(5), name: null } }, d)
  assert.equal(shown.onDisplay().length, 1)
  assert.equal(
    d.calls.some((c) => c.startsWith('set')),
    false,
  )
  assert.equal(d.value, 0)
})

test('handleNotify: a device without the Badging API shows the notification and nothing else', async () => {
  const d = icon({ supported: false })
  const shown = await notify({ A: { mail: withUnread(5), name: null } }, d)
  assert.equal(shown.onDisplay().length, 1)
  assert.deepEqual(d.calls, [])
})

test('handleNotify: a rejected setAppBadge (no permission) does not undo the notification', async () => {
  const d = icon({ rejects: true })
  const shown = await notify({ A: { mail: withUnread(5), name: null } }, d)
  assert.equal(shown.onDisplay().length, 1)
})

test('handleNotify: a push for a shared account alone leaves the badge: it is the own Inbox count', async () => {
  const d = icon({ before: 4 })
  const shown = await notify({ S: { mail: withUnread(9), name: 'Team' } }, d, ['S'])
  assert.equal(shown.onDisplay().length, 1)
  assert.deepEqual(d.calls, [])
})

test('handleNotify: the own Inbox count counts when a shared account is in the same push', async () => {
  const d = icon()
  await notify({ A: { mail: withUnread(3), name: null }, S: { mail: withUnread(9), name: 'Team' } }, d, ['S', 'A'])
  assert.equal(d.value, 3)
})

test('notices in French: the title keeps the no-break space before the colon, the fallbacks and the generic notice are French', async () => {
  assert.deepEqual(await loadCatalogs('fr-CA', [swText.name]), [])
  const FR = swText.in('fr-CA')
  const r = newMailNotices({ mailboxes: BOXES, emails: [email('e1', 1)] }, null, APP, undefined, FR)
  assert.equal(r.notices[0]?.title, 'Sender e1\u00a0: Subject e1')
  const bare = newMailNotices(
    {
      mailboxes: BOXES,
      emails: [email('e1', 1, { from: [{ name: null, email: 'a@example.com' }], subject: null, preview: '' })],
    },
    null,
    APP,
    undefined,
    FR,
  )
  assert.equal(bare.notices[0]?.title, 'a@example.com\u00a0: (sans objet)')
  const none = newMailNotices({ mailboxes: BOXES, emails: [email('e1', 1, { from: null })] }, null, APP, undefined, FR)
  assert.match(none.notices[0]?.title ?? '', /^Provenance inconnue\u00a0: /)

  const shared = pushIo({ B: { mail: { mailboxes: BOXES, emails: [email('b1', 2)] }, name: 'Support' } })
  const [support] = await pushNotices({ ...GENERIC, accounts: ['B'] }, shared.io, APP, FR)
  assert.equal(support?.title, 'Support\u00a0: Sender b1\u00a0: Subject b1')

  const generic = {
    title: 'Nouveau courriel',
    body: 'Vous avez de nouveaux messages',
    tag: 'new-mail',
    url: `${APP}#/`,
  }
  assert.deepEqual(await pushNotices({ ...GENERIC, accounts: ['A'] }, pushIo({ A: 'fail' }).io, APP, FR), [generic])
  const shown = board()
  await handleNotify({ ...GENERIC, accounts: ['A'] }, async () => pushIo({ A: 'fail' }).io, shown.reg, icon(), APP, FR)
  assert.deepEqual(shown.onDisplay(), [generic])

  const signedOut = board()
  const noSession = async (): Promise<PushIo> => {
    throw new Error('no session in the worker')
  }
  await handleNotify({ ...GENERIC, accounts: ['A'] }, noSession, signedOut.reg, icon(), APP, FR)
  assert.deepEqual(signedOut.onDisplay(), [generic])

  const quiet = board()
  await showPush(quiet.reg, [])
  assert.deepEqual(quiet.shown(), [])
})
