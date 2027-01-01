import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createLogger, textSink } from 'haraka/core'
import { JmapAccount } from '../../src/jmap/account.ts'
import { dispatch, type MethodSpec } from '../../src/jmap/dispatch.ts'
import { MethodError } from '../../src/jmap/errors.ts'
import { bodyValue } from '../../src/jmap/mail/body.ts'
import { emailMethods } from '../../src/jmap/mail/email.ts'
import { emailSetMethods } from '../../src/jmap/mail/email-set.ts'
import { CAP, DEFAULT_LIMITS, type JmapPrincipal } from '../../src/jmap/protocol.ts'
import type { AccountResolver } from '../../src/jmap/standard.ts'
import type { AccountStore } from '#store'
import { ALICE, BOB, type Harness, harness, type Json, message, only } from './support.ts'

const A = ALICE.accountId

describe('Email/set update and destroy, Email/import, Email/parse, Email/copy', () => {
  let h: Harness
  let box: Json
  before(async () => {
    h = await harness()
    const r = only(
      await h.call([
        ['Mailbox/set', { accountId: A, create: { a: { name: 'Projects' }, b: { name: 'Later' } } }, 'm'],
        ['Mailbox/get', { accountId: A, ids: null }, 'g'],
      ]),
      'Mailbox/get',
    )
    box = Object.fromEntries(r.list.map((m: Json) => [m.role ?? m.name, m.id]))
  })
  after(() => h.close())

  const state = async () => only(await h.call([['Email/get', { accountId: A, ids: [] }, 'g']])).state as string

  async function deliver(subject: string, flags: string[] = []): Promise<string> {
    await h.deliver(message({ subject }), { flags })
    const ids = only(await h.call([['Email/query', { accountId: A, filter: { subject } }, 'q']])).ids
    return ids[0]
  }

  const set = async (args: Json) => only(await h.call([['Email/set', { accountId: A, ...args }, 's']]))
  const read = async (id: string) =>
    only(await h.call([['Email/get', { accountId: A, ids: [id], properties: ['keywords', 'mailboxIds'] }, 'g']]))
      .list[0]

  it('patches keywords one by one and replaces them whole', async () => {
    const id = await deliver('keywords', ['\\Seen', 'old'])
    let r = await set({ update: { [id]: { 'keywords/$flagged': true, 'keywords/old': null, 'keywords/a~1b': true } } })
    assert.deepEqual(r.updated, { [id]: null })
    assert.deepEqual((await read(id)).keywords, { $seen: true, $flagged: true, 'a/b': true })
    r = await set({ update: { [id]: { keywords: { $answered: true, Custom: true } } } })
    assert.deepEqual(r.updated, { [id]: null })
    assert.deepEqual((await read(id)).keywords, { $answered: true, custom: true })
    r = await set({ update: { [id]: { keywords: null } } })
    assert.deepEqual((await read(id)).keywords, {})
  })

  describe('the keyword cap', () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`$label.k${i}`, true]))
    const flagsOf = (n: number) => Array.from({ length: n }, (_, i) => `$label.k${i}`)

    it('refuses a whole keyword set, a patch and a create above 64 with tooManyKeywords', async () => {
      const id = await deliver('at the cap', flagsOf(64))
      assert.deepEqual((await set({ update: { [id]: { 'keywords/$seen': true } } })).updated, { [id]: null })
      const over = await set({ update: { [id]: { 'keywords/$label.one-more': true } } })
      assert.equal(over.notUpdated[id].type, 'tooManyKeywords')
      assert.equal(Object.keys((await read(id)).keywords).length, 65, 'the refused patch changed nothing')
      const whole = await set({ update: { [id]: { keywords: many(65) } } })
      assert.equal(whole.notUpdated[id].type, 'tooManyKeywords')
      const created = await set({ create: { c: { mailboxIds: { [box.inbox]: true }, keywords: many(65) } } })
      assert.equal(created.notCreated.c.type, 'tooManyKeywords')
      const okay = await set({ create: { c: { mailboxIds: { [box.inbox]: true }, keywords: many(64) } } })
      assert.ok(okay.created.c.id)
    })

    it('lets a message an IMAP client gave more keywords change without adding one', async () => {
      const id = await deliver('above the cap', flagsOf(70))
      const seen = await set({ update: { [id]: { 'keywords/$seen': true } } })
      assert.deepEqual(seen.updated, { [id]: null }, 'a system flag is no label')
      assert.deepEqual((await set({ update: { [id]: { 'keywords/$label.k0': null } } })).updated, { [id]: null })
      const more = await set({ update: { [id]: { 'keywords/$label.extra': true } } })
      assert.equal(more.notUpdated[id].type, 'tooManyKeywords')
    })
  })

  it('refuses bad keyword and property patches', async () => {
    const id = await deliver('bad patches')
    const cases: [Json, string][] = [
      [{ 'keywords/a b': true }, 'invalidProperties'],
      [{ 'keywords/a b': null }, 'invalidProperties'],
      [{ 'keywords/$seen': false }, 'invalidProperties'],
      [{ keywords: { $seen: 1 } }, 'invalidProperties'],
      [{ keywords: { $seen: true }, 'keywords/$flagged': true }, 'invalidPatch'],
      [{ 'keywords/$seen/deeper': true }, 'invalidPatch'],
      [{ subject: 'new' }, 'invalidProperties'],
      [{ mailboxIds: {} }, 'invalidProperties'],
      [{ mailboxIds: { nope: true } }, 'invalidProperties'],
      [{ [`mailboxIds/${box.inbox}`]: false }, 'invalidProperties'],
      [{ mailboxIds: [] }, 'invalidProperties'],
    ]
    for (const [patch, type] of cases) {
      const r = await set({ update: { [id]: patch } })
      assert.equal(r.notUpdated?.[id]?.type, type, JSON.stringify(patch))
    }
    const r = await set({ update: { nope: { 'keywords/$seen': true } } })
    assert.equal(r.notUpdated.nope.type, 'notFound')
  })

  it('patches and replaces mailboxIds, moving where it can', async () => {
    const id = await deliver('mailboxes', ['\\Flagged'])
    await set({ update: { [id]: { [`mailboxIds/${box.Projects}`]: true } } })
    assert.deepEqual((await read(id)).mailboxIds, { [box.inbox]: true, [box.Projects]: true })
    await set({ update: { [id]: { [`mailboxIds/${box.inbox}`]: null } } })
    assert.deepEqual((await read(id)).mailboxIds, { [box.Projects]: true })
    await set({ update: { [id]: { mailboxIds: { [box.Later]: true } } } })
    assert.deepEqual((await read(id)).mailboxIds, { [box.Later]: true })
    // one copy into two new mailboxes: the copy runs before the move takes the source away
    const r = await set({ update: { [id]: { mailboxIds: { [box.archive]: true, [box.inbox]: true } } } })
    assert.deepEqual(r.updated, { [id]: null })
    const now = await read(id)
    assert.deepEqual(now.mailboxIds, { [box.archive]: true, [box.inbox]: true })
    assert.deepEqual(now.keywords, { $flagged: true })
    await set({ update: { [id]: { mailboxIds: { [box.trash]: true } } } })
    assert.deepEqual((await read(id)).mailboxIds, { [box.trash]: true })
    const same = await set({ update: { [id]: { mailboxIds: { [box.trash]: true }, 'keywords/$seen': true } } })
    assert.deepEqual(same.updated, { [id]: null })
  })

  it('takes mailbox creation ids and checks create arguments', async () => {
    const [m, e]: Json = await h.call([
      ['Mailbox/set', { accountId: A, create: { nb: { name: 'Fresh' } } }, 'm'],
      [
        'Email/set',
        {
          accountId: A,
          create: {
            ok: { mailboxIds: { '#nb': true }, receivedAt: '2026-01-02T03:04:05Z', keywords: { $seen: true } },
            two: { mailboxIds: { '#nb': true, [box.Later]: true }, subject: 'two boxes' },
            unresolved: { mailboxIds: { '#nope': true } },
            noBlob: { mailboxIds: { '#nb': true }, attachments: [{ blobId: '#nope', type: 'image/png' }] },
            noBox: { subject: 'x' },
            emptyBox: { mailboxIds: {} },
            badKeyword: { mailboxIds: { '#nb': true }, keywords: { 'a(b': true } },
            badDate: { mailboxIds: { '#nb': true }, receivedAt: '2026-01-02T03:04:05+01:00' },
            numberDate: { mailboxIds: { '#nb': true }, receivedAt: 5 },
          },
        },
        'e',
      ],
    ])
    const fresh = m[1].created.nb.id
    const r = e[1]
    const got = await h.call([
      [
        'Email/get',
        { accountId: A, ids: [r.created.ok.id], properties: ['mailboxIds', 'receivedAt', 'keywords'] },
        'g',
      ],
    ])
    assert.deepEqual(only(got).list[0], {
      id: r.created.ok.id,
      mailboxIds: { [fresh]: true },
      receivedAt: '2026-01-02T03:04:05Z',
      keywords: { $seen: true },
    })
    assert.deepEqual(Object.fromEntries(Object.entries(r.notCreated).map(([k, v]) => [k, (v as Json).properties])), {
      noBox: ['mailboxIds'],
      unresolved: ['mailboxIds'],
      noBlob: undefined,
      emptyBox: ['mailboxIds'],
      badKeyword: ['keywords'],
      badDate: ['receivedAt'],
      numberDate: ['receivedAt'],
    })
  })

  it('destroys emails in every mailbox and reports unknown ids', async () => {
    const id = await deliver('doomed')
    await set({ update: { [id]: { [`mailboxIds/${box.Projects}`]: true } } })
    const r = await set({ destroy: [id, 'nope'] })
    assert.deepEqual(r.destroyed, [id])
    assert.equal(r.notDestroyed.nope.type, 'notFound')
    const g = only(await h.call([['Email/get', { accountId: A, ids: [id], properties: ['id'] }, 'g']]))
    assert.deepEqual(g.notFound, [id])
  })

  it('checks ifInState', async () => {
    const s = await state()
    const [bad] = await h.call([['Email/set', { accountId: A, ifInState: 'not-it', destroy: [] }, 's']])
    assert.deepEqual([bad?.[0], bad?.[1].type], ['error', 'stateMismatch'])
    const good = await set({ ifInState: s, destroy: [] })
    assert.equal(good.oldState, s)
    for (const method of ['Email/import', 'Email/copy']) {
      const [r] = await h.call([
        [method, { accountId: A, fromAccountId: 'other', ifInState: 'not-it', emails: {}, create: {} }, 'x'],
      ])
      assert.equal(r?.[0], 'error')
    }
    const [imp] = await h.call([['Email/import', { accountId: A, ifInState: 'not-it', emails: {} }, 'x']])
    assert.equal(imp?.[1].type, 'stateMismatch')
  })

  async function upload(body: string, type = 'message/rfc822'): Promise<string> {
    const res = await h.fetch(`/jmap/upload/${A}/`, {
      method: 'POST',
      body: body.replace(/\r?\n/g, '\r\n'),
      headers: { 'content-type': type },
    })
    assert.equal(res.status, 201)
    return ((await res.json()) as Json).blobId
  }

  const NESTED = [
    'From: Outer <outer@example.org>',
    'Subject: outer',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Gr=C3=BC=C3=9Fe, soft=',
    'break',
    '--b1',
    'Content-Type: message/rfc822',
    '',
    'From: Inner <inner@example.org>',
    'Subject: inner',
    'Message-ID: <inner@example.org>',
    'Content-Type: text/plain',
    'Content-Transfer-Encoding: base64',
    '',
    'aW5uZXIgYm9keQ==',
    '--b1--',
    '',
  ].join('\n')

  it('imports an uploaded blob and a part blob', async () => {
    const blobId = await upload(NESTED)
    const r = only(
      await h.call([
        [
          'Email/import',
          {
            accountId: A,
            emails: {
              whole: { blobId, mailboxIds: { [box.inbox]: true }, keywords: { $seen: true } },
              missing: { mailboxIds: { [box.inbox]: true } },
              unknown: { blobId: 'no-such-blob', mailboxIds: { [box.inbox]: true } },
              unresolved: { blobId: '#nope', mailboxIds: { [box.inbox]: true } },
              noBox: { blobId, mailboxIds: {} },
            },
          },
          'i',
        ],
      ]),
    )
    assert.equal(r.created.whole.blobId, blobId)
    assert.deepEqual(r.notCreated.missing.properties, ['blobId'])
    assert.deepEqual([r.notCreated.unknown.type, r.notCreated.unknown.properties], ['invalidProperties', ['blobId']])
    assert.deepEqual(r.notCreated.unresolved.properties, ['blobId'])
    assert.deepEqual(r.notCreated.noBox.properties, ['mailboxIds'])
    const outer = only(
      await h.call([
        ['Email/get', { accountId: A, ids: [r.created.whole.id], properties: ['attachments', 'subject'] }, 'g'],
      ]),
    ).list[0]
    assert.equal(outer.subject, 'outer')
    const part = outer.attachments[0].blobId as string
    const r2 = only(
      await h.call([
        ['Email/import', { accountId: A, emails: { inner: { blobId: part, mailboxIds: { [box.Later]: true } } } }, 'i'],
      ]),
    )
    const inner = only(
      await h.call([
        [
          'Email/get',
          { accountId: A, ids: [r2.created.inner.id], properties: ['subject', 'mailboxIds', 'blobId'] },
          'g',
        ],
      ]),
    ).list[0]
    assert.equal(inner.subject, 'inner')
    assert.deepEqual(inner.mailboxIds, { [box.Later]: true })
    assert.notEqual(inner.blobId, part)
    const [bad] = await h.call([['Email/import', { accountId: A, emails: [] }, 'i']])
    assert.deepEqual([bad?.[0], bad?.[1].type], ['error', 'invalidArguments'])
    const many = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`e${i}`, {}]))
    const [big] = await h.call([['Email/import', { accountId: A, emails: many }, 'i']])
    assert.equal(big?.[1].type, 'requestTooLarge')
  })

  it('parses an upload with a nested message/rfc822', async () => {
    const blobId = await upload(NESTED)
    const junk = await upload('', 'application/octet-stream')
    const r = only(
      await h.call([
        [
          'Email/parse',
          { accountId: A, blobIds: [blobId, 'no-such-blob', '#nope', junk], fetchAllBodyValues: true },
          'p',
        ],
      ]),
    )
    assert.deepEqual(r.notFound, ['no-such-blob', '#nope'])
    assert.deepEqual(r.notParsable, [junk])
    const e = r.parsed[blobId]
    assert.equal(e.subject, 'outer')
    assert.deepEqual(e.from, [{ name: 'Outer', email: 'outer@example.org' }])
    assert.equal(e.hasAttachment, true)
    assert.equal(e.attachments[0].type, 'message/rfc822')
    const text = e.textBody[0].partId
    assert.equal(e.bodyValues[text].value, 'Grüße, softbreak')
    // RFC 8621 §4.1.4: an attached message is a leaf, so its text is no body value of the outer one
    assert.equal(Object.keys(e.bodyValues).length, 1)
    for (const p of ['id', 'mailboxIds', 'keywords', 'receivedAt', 'threadId']) assert.equal(p in e, false)
    const inner = only(
      await h.call([
        [
          'Email/parse',
          {
            accountId: A,
            blobIds: [e.attachments[0].blobId],
            properties: ['subject', 'messageId', 'id', 'threadId', 'blobId', 'size', 'bodyValues'],
            fetchTextBodyValues: true,
          },
          'p',
        ],
      ]),
    ).parsed[e.attachments[0].blobId]
    assert.equal(inner.subject, 'inner')
    assert.deepEqual(inner.messageId, ['inner@example.org'])
    assert.equal(inner.id, null)
    assert.equal(inner.threadId, null)
    assert.equal(inner.blobId, e.attachments[0].blobId)
    assert.equal(inner.size, e.attachments[0].size)
    assert.deepEqual(Object.values(inner.bodyValues), [
      { value: 'inner body', isEncodingProblem: false, isTruncated: false },
    ])
    const none = only(await h.call([['Email/parse', { accountId: A }, 'p']]))
    assert.deepEqual([none.parsed, none.notFound, none.notParsable], [null, null, null])
    const [bad] = await h.call([['Email/parse', { accountId: A, blobIds: [blobId], properties: ['nope'] }, 'p']])
    assert.equal(bad?.[1].type, 'invalidArguments')
    const [big] = await h.call([
      ['Email/parse', { accountId: A, blobIds: Array.from({ length: 501 }, (_, i) => `b${i}`) }, 'p'],
    ])
    assert.equal(big?.[1].type, 'requestTooLarge')
  })

  it('refuses Email/copy within one account and from unknown accounts', async () => {
    const calls: [Json, string][] = [
      [{ accountId: A, fromAccountId: A, create: {} }, 'invalidArguments'],
      [{ accountId: A, fromAccountId: 'acc-nobody', create: {} }, 'fromAccountNotFound'],
      [{ accountId: 'acc-nobody', fromAccountId: A, create: {} }, 'accountNotFound'],
      [{ accountId: A, fromAccountId: BOB.accountId, create: {} }, 'fromAccountNotFound'],
    ]
    for (const [args, type] of calls) {
      const [r] = await h.call([['Email/copy', args, 'c']])
      assert.deepEqual([r?.[0], r?.[1].type], ['error', type], JSON.stringify(args))
    }
  })
})

/** Email/copy between two accounts, which the single-principal server cannot reach: the methods on a two-account resolver. */
describe('Email/copy between accounts', () => {
  let h: Harness
  const open = new Map<string, JmapAccount>()
  const principals = new Map<string, JmapPrincipal>([
    [ALICE.accountId, ALICE],
    [BOB.accountId, BOB],
  ])
  const resolve: AccountResolver = async (_ctx, id) => {
    if (id === 'acc-readonly') throw new MethodError('accountReadOnly')
    const principal = principals.get(id)
    if (!principal) throw new MethodError('accountNotFound')
    let account = open.get(id)
    if (!account) {
      await h.store.ensureAccount(principal.accountId)
      account = new JmapAccount(faulty(await h.store.open(principal.accountId)), principal)
      open.set(id, account)
    }
    return account
  }
  /** The store, except that flag changes and copies fail while `failing` is set. */
  let failing = false
  const faulty = (store: AccountStore) =>
    new Proxy(store, {
      get(target, p) {
        const v = Reflect.get(target, p)
        if (typeof v !== 'function') return v
        if (failing && (p === 'store' || p === 'copy'))
          return async () => {
            throw new Error('the disk is on fire')
          }
        return v.bind(target)
      },
    })
  const sets = emailSetMethods(resolve, { hostname: 'test.example', now: Date.now })
  const methods = new Map<string, MethodSpec>([
    ['Email/copy', { capability: CAP.mail, handler: sets.copy }],
    ['Email/set', { capability: CAP.mail, handler: sets.set }],
    ['Email/get', { capability: CAP.mail, handler: emailMethods(resolve).get }],
  ])
  const logs: string[] = []
  const call = async (calls: [string, Json, string][]) =>
    (
      await dispatch(
        { using: [CAP.core, CAP.mail], methodCalls: calls },
        {
          methods,
          capabilities: new Set([CAP.core, CAP.mail]),
          limits: DEFAULT_LIMITS,
          principal: ALICE,
          log: createLogger({ sinks: [textSink((l) => logs.push(l))], level: 'debug' }, { scope: 'boot' }),
          signal: new AbortController().signal,
          sessionState: () => 's',
        },
      )
    ).methodResponses as Json[]

  before(async () => {
    h = await harness()
  })
  after(async () => {
    for (const a of open.values()) await a.store.close()
    await h.close()
  })

  it('copies with the source keywords or given ones, then destroys the originals', async () => {
    await h.deliver(message({ subject: 'share me' }), { account: BOB.accountId, flags: ['\\Seen', '\\Flagged'] })
    await h.deliver(message({ subject: 'and me' }), { account: BOB.accountId })
    const bob = await resolve({} as never, BOB.accountId)
    await bob.view.sync()
    const [first, second] = [...bob.view.emails.values()]
    const alice = await resolve({} as never, A)
    await alice.view.sync()
    const inbox = [...alice.view.mailboxes.keys()][0] as string
    const res = await call([
      [
        'Email/copy',
        {
          accountId: A,
          fromAccountId: BOB.accountId,
          create: {
            c1: { id: first?.id, mailboxIds: { [inbox]: true } },
            c2: {
              id: second?.id,
              mailboxIds: { [inbox]: true },
              keywords: { $answered: true },
              receivedAt: '2026-05-05T05:05:05Z',
            },
            gone: { id: 'nope', mailboxIds: { [inbox]: true } },
            noBox: { id: first?.id, mailboxIds: {} },
          },
          onSuccessDestroyOriginal: true,
        },
        'c',
      ],
      ['Email/get', { accountId: A, ids: ['#c1', '#c2'], properties: ['keywords', 'subject', 'receivedAt'] }, 'g'],
    ])
    assert.deepEqual(
      res.map((r) => r[0]),
      ['Email/copy', 'Email/set', 'Email/get'],
    )
    const copy = res[0][1]
    assert.equal(copy.fromAccountId, BOB.accountId)
    assert.deepEqual(Object.keys(copy.created).sort(), ['c1', 'c2'])
    assert.equal(copy.notCreated.gone.type, 'notFound')
    assert.deepEqual(copy.notCreated.noBox.properties, ['mailboxIds'])
    assert.deepEqual(res[1][1].destroyed.sort(), [first?.id, second?.id].sort())
    const [c1, c2] = res[2][1].list
    assert.deepEqual(c1.keywords, { $seen: true, $flagged: true })
    assert.equal(c1.subject, 'share me')
    assert.deepEqual(c2.keywords, { $answered: true })
    assert.equal(c2.receivedAt, '2026-05-05T05:05:05Z')
    await bob.view.sync()
    assert.equal(bob.view.emails.size, 0)
  })

  it('passes destroyFromIfInState on and checks its own ifInState', async () => {
    await h.deliver(message({ subject: 'kept' }), { account: BOB.accountId })
    const bob = await resolve({} as never, BOB.accountId)
    await bob.view.sync()
    const [only1] = [...bob.view.emails.values()]
    const alice = await resolve({} as never, A)
    const inbox = [...alice.view.mailboxes.keys()][0] as string
    const res = await call([
      [
        'Email/copy',
        {
          accountId: A,
          fromAccountId: BOB.accountId,
          create: { k: { id: only1?.id, mailboxIds: { [inbox]: true } } },
          onSuccessDestroyOriginal: true,
          destroyFromIfInState: 'stale',
        },
        'c',
      ],
      ['Email/copy', { accountId: A, fromAccountId: BOB.accountId, ifInState: 'stale', create: {} }, 'd'],
      ['Email/copy', { accountId: A, fromAccountId: BOB.accountId, create: [] }, 'e'],
      ['Email/copy', { accountId: A, fromAccountId: 'acc-readonly', create: {} }, 'f'],
    ])
    // RFC 8620 §5.4: the refused implicit destroy is an error response after the copy's, which still succeeds
    assert.deepEqual(
      res.map((r) => [r[0], r[2]]),
      [
        ['Email/copy', 'c'],
        ['error', 'c'],
        ['error', 'd'],
        ['error', 'e'],
        ['error', 'f'],
      ],
    )
    assert.equal(typeof res[0][1].created.k.id, 'string')
    assert.equal(res[1][1].type, 'stateMismatch')
    assert.equal(res[2][1].type, 'stateMismatch')
    assert.equal(res[3][1].type, 'invalidArguments')
    assert.deepEqual([res[4][0], res[4][1].type], ['error', 'accountReadOnly'])
    await bob.view.sync()
    assert.equal(bob.view.emails.size, 1)
  })

  it('reports a store failure against each email it hit', async () => {
    await h.deliver(message({ subject: 'fragile' }), { account: BOB.accountId })
    const bob = await resolve({} as never, BOB.accountId)
    await bob.view.sync()
    const [rec] = [...bob.view.emails.values()]
    const boxes = [...bob.view.mailboxes.keys()]
    failing = true
    const res = await call([
      [
        'Email/set',
        {
          accountId: BOB.accountId,
          update: { [rec?.id as string]: { 'keywords/$seen': true, mailboxIds: { [boxes[1] as string]: true } } },
        },
        's',
      ],
    ])
    failing = false
    const r = res[0][1]
    assert.equal(r.updated, null)
    assert.deepEqual(r.notUpdated[rec?.id as string], { type: 'notFound', description: 'the disk is on fire' })
  })
})

/** RFC 8621 §4.1.4 EmailBodyValue: charsets, encoding problems, truncation (body.ts). */
describe('body values', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  const MSG = (type: string, cte: string, body: string) =>
    [
      'From: a@example.org',
      'Subject: values',
      `Content-Type: ${type}`,
      `Content-Transfer-Encoding: ${cte}`,
      '',
      body,
      '',
    ].join('\r\n')

  async function values(raw: string | Buffer, extra: Json = {}): Promise<Json> {
    const res = await h.fetch(`/jmap/upload/${A}/`, { method: 'POST', body: raw })
    const blobId = ((await res.json()) as Json).blobId
    const r = only(
      await h.call([
        [
          'Email/parse',
          { accountId: A, blobIds: [blobId], properties: ['bodyValues'], fetchAllBodyValues: true, ...extra },
          'p',
        ],
      ]),
    )
    return Object.values(r.parsed[blobId].bodyValues)[0]
  }

  it('decodes charsets, defaulting to UTF-8 and flagging unknown ones', async () => {
    assert.deepEqual(await values(MSG('text/plain', '7bit', 'no charset ü'.normalize())), {
      value: 'no charset ü\n',
      isEncodingProblem: false,
      isTruncated: false,
    })
    const latin1 = Buffer.concat([
      Buffer.from(MSG('text/plain; charset=ISO-8859-1', '8bit', '').trimEnd()),
      Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x47, 0x72, 0xfc, 0xdf, 0x65, 0x0d, 0x0a]),
    ])
    assert.equal((await values(latin1)).value, 'Grüße\n')
    assert.equal((await values(MSG('text/plain; charset=us-ascii', '7bit', 'plain'))).value, 'plain\n')
    const cp1252 = Buffer.concat([
      Buffer.from(MSG('text/plain', '8bit', '').trimEnd()),
      Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x80, 0x0d, 0x0a]),
    ])
    assert.deepEqual(await values(cp1252), { value: '€\n', isEncodingProblem: true, isTruncated: false })
    const unknown = await values(MSG('text/plain; charset=x-klingon', '7bit', 'qapla'))
    assert.deepEqual([unknown.value, unknown.isEncodingProblem], ['qapla\n', true])
    const broken = await values(
      MSG('text/plain; charset=utf-8', 'base64', Buffer.from([0x61, 0xff, 0x62]).toString('base64')),
    )
    assert.deepEqual([broken.value, broken.isEncodingProblem], ['a\uFFFDb', true])
  })

  it('reads a part without a charset as US-ASCII', () => {
    assert.deepEqual(bodyValue(Buffer.from('plain'), null, null), {
      value: 'plain',
      isEncodingProblem: false,
      isTruncated: false,
    })
  })

  it('decodes quoted-printable with soft breaks and transport padding', async () => {
    const v = await values(
      MSG('text/plain; charset=utf-8', 'quoted-printable', 'a=3Db=  \r\nc =\r\nd  \r\n=E2=82=AC=ZZ'),
    )
    assert.equal(v.value, 'a=bc d\n€=ZZ\n')
  })

  it('truncates at maxBodyValueBytes without splitting a character', async () => {
    const raw = MSG('text/plain; charset=utf-8', '8bit', 'ab€cd')
    assert.deepEqual(await values(raw, { maxBodyValueBytes: 4 }), {
      value: 'ab',
      isEncodingProblem: false,
      isTruncated: true,
    })
    assert.deepEqual(await values(raw, { maxBodyValueBytes: 5 }), {
      value: 'ab€',
      isEncodingProblem: false,
      isTruncated: true,
    })
    assert.deepEqual(await values(raw, { maxBodyValueBytes: 100 }), {
      value: 'ab€cd\n',
      isEncodingProblem: false,
      isTruncated: false,
    })
  })

  it('reads a long part only up to what maxBodyValueBytes keeps, cutting no character', async () => {
    const raw = MSG('text/plain; charset=utf-8', '8bit', 'é'.repeat(100))
    assert.deepEqual(await values(raw, { maxBodyValueBytes: 5 }), {
      value: 'éé',
      isEncodingProblem: false,
      isTruncated: true,
    })
    const ascii = MSG('text/plain; charset=us-ascii', '8bit', 'é'.repeat(100))
    assert.deepEqual(await values(ascii, { maxBodyValueBytes: 5 }), {
      value: 'éé',
      isEncodingProblem: false,
      isTruncated: true,
    })
  })
})
