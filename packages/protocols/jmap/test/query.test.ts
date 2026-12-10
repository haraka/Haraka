import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { ALICE, BOB, type Harness, harness, type Json, only } from './support.ts'

const A = ALICE.accountId
const T0 = Date.UTC(2026, 10, 1, 12)
const HOUR = 3_600_000

const raw = (headers: Record<string, string>, body: string, type = 'text/plain; charset=utf-8') =>
  [
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    'MIME-Version: 1.0',
    `Content-Type: ${type}`,
    '',
    body,
    '',
  ].join('\n')

const withAttachment = (headers: Record<string, string>) =>
  raw(
    headers,
    [
      '--b1',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Invoice attached, banana budget.',
      '--b1',
      'Content-Type: application/pdf; name="invoice.pdf"',
      'Content-Disposition: attachment; filename="invoice.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('%PDF-1.4 not really a pdf '.repeat(40)).toString('base64'),
      '--b1--',
    ].join('\n'),
    'multipart/mixed; boundary="b1"',
  )

/** The fixture: m2 replies to m1, so they share a thread; the rest stand alone. */
const CORPUS: { key: string; mailbox?: string; flags: string[]; date: number; raw: string }[] = [
  {
    key: 'm1',
    flags: [],
    date: T0,
    raw: raw(
      {
        From: 'Carol <carol@example.org>',
        To: 'Alice <alice@example.com>',
        Subject: 'Apple pie',
        Date: 'Sun, 1 Nov 2026 09:00:00 +0000',
        'Message-ID': '<m1@example.org>',
      },
      'A recipe with cinnamon.',
    ),
  },
  {
    key: 'm2',
    flags: ['\\Seen', '\\Flagged'],
    date: T0 + HOUR,
    raw: raw(
      {
        From: 'bob@example.net',
        To: 'Alice <alice@example.com>',
        Subject: 'Re: Apple pie',
        Date: 'Sun, 1 Nov 2026 15:00:00 +0000',
        'Message-ID': '<m2@example.org>',
        'In-Reply-To': '<m1@example.org>',
        References: '<m1@example.org>',
      },
      'Needs more cinnamon and nutmeg.',
    ),
  },
  {
    key: 'm3',
    mailbox: 'Archive',
    flags: ['$Custom'],
    date: T0 + 2 * HOUR,
    raw: withAttachment({
      From: 'Zed <aaron@example.org>',
      To: 'Bob <bob@example.com>',
      Cc: 'dave@example.org',
      Bcc: 'eve@example.org',
      Subject: 'Banana',
      Date: 'Sun, 1 Nov 2026 08:00:00 +0000',
      'Message-ID': '<m3@example.org>',
    }),
  },
  {
    key: 'm4',
    flags: ['\\Seen'],
    date: T0 + 3 * HOUR,
    raw: raw(
      {
        From: 'adam@example.org',
        To: 'zoe@example.org',
        Subject: 'cherry',
        Date: 'Sun, 1 Nov 2026 10:00:00 +0000',
        'Message-ID': '<m4@example.org>',
        'X-Tag': 'blue sky',
      },
      '<p>Cherry <b>tart</b> tonight</p>',
      'text/html; charset=utf-8',
    ),
  },
]

describe('Email/query', () => {
  let h: Harness
  /** fixture key → email id */
  const id: Record<string, string> = {}
  let box: Record<string, string>
  let sizes: Record<string, number>
  const query = async (args: Json) => (await h.call([['Email/query', { accountId: A, ...args }, 'q']]))[0] as Json
  const ids = async (args: Json) => {
    const [name, r] = await query(args)
    if (name === 'error') throw new Error(JSON.stringify(r))
    return (r.ids as string[]).map((x) => Object.keys(id).find((k) => id[k] === x))
  }
  const error = async (args: Json) => {
    const [name, r] = await query(args)
    assert.equal(name, 'error', JSON.stringify(r))
    return r.type as string
  }

  before(async () => {
    h = await harness()
    for (const m of CORPUS)
      await h.deliver(m.raw, { flags: m.flags, date: m.date, ...(m.mailbox ? { mailbox: m.mailbox } : {}) })
    const [q, g, mb]: Json = await h.call([
      ['Email/query', { accountId: A }, 'q'],
      [
        'Email/get',
        {
          accountId: A,
          '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
          properties: ['messageId', 'size'],
        },
        'g',
      ],
      ['Mailbox/get', { accountId: A, ids: null, properties: ['role'] }, 'm'],
    ])
    assert.equal((q[1].ids as string[]).length, CORPUS.length)
    sizes = {}
    for (const e of g[1].list as Json[]) {
      const k = (e.messageId[0] as string).split('@')[0] as string
      id[k] = e.id
      sizes[k] = e.size
    }
    box = Object.fromEntries((mb[1].list as Json[]).map((m) => [m.role, m.id]))
  })
  after(() => h.close())

  describe('filters', () => {
    it('matches everything without a filter or with an empty condition', async () => {
      assert.deepEqual(await ids({}), ['m4', 'm3', 'm2', 'm1'])
      assert.deepEqual(await ids({ filter: {} }), ['m4', 'm3', 'm2', 'm1'])
      assert.deepEqual(await ids({ filter: null }), ['m4', 'm3', 'm2', 'm1'])
    })

    it('filters on mailboxes', async () => {
      assert.deepEqual(await ids({ filter: { inMailbox: box.archive } }), ['m3'])
      assert.deepEqual(await ids({ filter: { inMailboxOtherThan: [box.inbox] } }), ['m3'])
      assert.deepEqual(await ids({ filter: { inMailboxOtherThan: [] } }), ['m4', 'm3', 'm2', 'm1'])
      assert.deepEqual(await ids({ filter: { inMailbox: 'no-such-mailbox' } }), [])
    })

    it('filters on receivedAt: before is exclusive, after inclusive', async () => {
      const at = new Date(T0 + HOUR).toISOString()
      assert.deepEqual(await ids({ filter: { before: at } }), ['m1'])
      assert.deepEqual(await ids({ filter: { after: at } }), ['m4', 'm3', 'm2'])
      assert.deepEqual(await ids({ filter: { after: at, before: new Date(T0 + 3 * HOUR).toISOString() } }), [
        'm3',
        'm2',
      ])
    })

    it('filters on size: minSize inclusive, maxSize exclusive', async () => {
      const s = sizes.m3 as number
      assert.ok(Object.values(sizes).every((x) => x < s || x === s))
      assert.deepEqual(await ids({ filter: { minSize: s } }), ['m3'])
      assert.deepEqual(await ids({ filter: { maxSize: s } }), ['m4', 'm2', 'm1'])
      assert.deepEqual(await ids({ filter: { minSize: s + 1 } }), [])
    })

    it('filters on keywords, system flags mapped and case-insensitive', async () => {
      assert.deepEqual(await ids({ filter: { hasKeyword: '$seen' } }), ['m4', 'm2'])
      assert.deepEqual(await ids({ filter: { notKeyword: '$seen' } }), ['m3', 'm1'])
      assert.deepEqual(await ids({ filter: { hasKeyword: '$custom' } }), ['m3'])
      assert.deepEqual(await ids({ filter: { hasKeyword: '$CUSTOM' } }), ['m3'])
      assert.deepEqual(await ids({ filter: { hasKeyword: '$flagged' } }), ['m2'])
    })

    it('filters on thread keywords', async () => {
      assert.deepEqual(await ids({ filter: { someInThreadHaveKeyword: '$flagged' } }), ['m2', 'm1'])
      assert.deepEqual(await ids({ filter: { noneInThreadHaveKeyword: '$flagged' } }), ['m4', 'm3'])
      assert.deepEqual(await ids({ filter: { allInThreadHaveKeyword: '$seen' } }), ['m4'])
      assert.deepEqual(await ids({ filter: { allInThreadHaveKeyword: '$custom' } }), ['m3'])
    })

    it('filters on hasAttachment', async () => {
      assert.deepEqual(await ids({ filter: { hasAttachment: true } }), ['m3'])
      assert.deepEqual(await ids({ filter: { hasAttachment: false } }), ['m4', 'm2', 'm1'])
    })

    it('searches the text fields', async () => {
      assert.deepEqual(await ids({ filter: { text: 'cinnamon' } }), ['m2', 'm1'])
      assert.deepEqual(await ids({ filter: { text: 'zed' } }), ['m3'])
      assert.deepEqual(await ids({ filter: { from: 'carol' } }), ['m1'])
      assert.deepEqual(await ids({ filter: { to: 'zoe' } }), ['m4'])
      assert.deepEqual(await ids({ filter: { cc: 'dave' } }), ['m3'])
      assert.deepEqual(await ids({ filter: { bcc: 'eve' } }), ['m3'])
      assert.deepEqual(await ids({ filter: { subject: 'apple' } }), ['m2', 'm1'])
      assert.deepEqual(await ids({ filter: { body: 'nutmeg' } }), ['m2'])
      assert.deepEqual(await ids({ filter: { body: 'tart' } }), ['m4'])
      assert.deepEqual(await ids({ filter: { subject: 'cinnamon' } }), [])
    })

    it('matches a header by name, or by name and value', async () => {
      assert.deepEqual(await ids({ filter: { header: ['X-Tag'] } }), ['m4'])
      assert.deepEqual(await ids({ filter: { header: ['x-tag', 'sky'] } }), ['m4'])
      assert.deepEqual(await ids({ filter: { header: ['X-Tag', 'green'] } }), [])
      assert.deepEqual(await ids({ filter: { header: ['In-Reply-To'] } }), ['m2'])
    })

    it('ANDs the properties of one condition', async () => {
      assert.deepEqual(await ids({ filter: { text: 'cinnamon', hasKeyword: '$seen' } }), ['m2'])
    })

    it('combines conditions with AND, OR and NOT, nested', async () => {
      const seen = { hasKeyword: '$seen' }
      const apple = { subject: 'apple' }
      assert.deepEqual(await ids({ filter: { operator: 'AND', conditions: [seen, apple] } }), ['m2'])
      assert.deepEqual(await ids({ filter: { operator: 'OR', conditions: [seen, apple] } }), ['m4', 'm2', 'm1'])
      assert.deepEqual(await ids({ filter: { operator: 'NOT', conditions: [seen, apple] } }), ['m3'])
      assert.deepEqual(
        await ids({
          filter: {
            operator: 'AND',
            conditions: [
              { operator: 'NOT', conditions: [{ inMailbox: box.archive }] },
              { operator: 'OR', conditions: [{ from: 'adam' }, { body: 'recipe' }] },
            ],
          },
        }),
        ['m4', 'm1'],
      )
      assert.deepEqual(await ids({ filter: { operator: 'AND', conditions: [] } }), ['m4', 'm3', 'm2', 'm1'])
      assert.deepEqual(await ids({ filter: { operator: 'OR', conditions: [] } }), [])
    })

    it('rejects filters it cannot process', async () => {
      assert.equal(await error({ filter: { operator: 'XOR', conditions: [] } }), 'unsupportedFilter')
      assert.equal(await error({ filter: { operator: 'AND', conditions: {} } }), 'invalidArguments')
      assert.equal(await error({ filter: { operator: 'AND', conditions: [1] } }), 'invalidArguments')
      assert.equal(await error({ filter: { operator: 'OR', conditions: [{ nope: 1 }] } }), 'unsupportedFilter')
      assert.equal(await error({ filter: { minSize: -1 } }), 'invalidArguments')
      assert.equal(await error({ filter: { maxSize: 1.5 } }), 'invalidArguments')
      assert.equal(await error({ filter: { inMailboxOtherThan: 'x' } }), 'invalidArguments')
      assert.equal(await error({ filter: { inMailboxOtherThan: [1] } }), 'invalidArguments')
      assert.equal(await error({ filter: { hasAttachment: 'yes' } }), 'invalidArguments')
      assert.equal(await error({ filter: { inMailbox: 3 } }), 'invalidArguments')
      assert.equal(await error({ filter: { hasKeyword: null } }), 'invalidArguments')
      assert.equal(await error({ filter: { before: '2026-11-01T12:00:00' } }), 'invalidArguments')
      assert.equal(await error({ filter: { after: 'yesterday Z' } }), 'invalidArguments')
      assert.equal(await error({ filter: { text: 5 } }), 'invalidArguments')
      assert.equal(await error({ filter: { header: [] } }), 'invalidArguments')
      assert.equal(await error({ filter: { header: ['a', 'b', 'c'] } }), 'invalidArguments')
      assert.equal(await error({ filter: { header: [1] } }), 'invalidArguments')
      assert.equal(await error({ filter: 'subject' }), 'invalidArguments')
    })
  })

  describe('sort', () => {
    const by = (property: string, isAscending?: boolean, extra: Json = {}) =>
      ids({ sort: [{ property, ...(isAscending === undefined ? {} : { isAscending }), ...extra }] })

    it('sorts by receivedAt, newest first by default, ascending when asked or omitted', async () => {
      assert.deepEqual(await ids({}), ['m4', 'm3', 'm2', 'm1'])
      assert.deepEqual(await by('receivedAt'), ['m1', 'm2', 'm3', 'm4'])
      assert.deepEqual(await by('receivedAt', false), ['m4', 'm3', 'm2', 'm1'])
      assert.deepEqual(await ids({ sort: [] }), await ids({ sort: [] }))
    })

    it('sorts by size and sentAt', async () => {
      const bySize = Object.keys(sizes).toSorted((a, b) => (sizes[a] as number) - (sizes[b] as number))
      assert.deepEqual(await by('size', true), bySize)
      assert.deepEqual(await by('size', false), bySize.toReversed())
      assert.deepEqual(await by('sentAt', true), ['m3', 'm1', 'm4', 'm2'])
    })

    it('sorts from and to by the display name, else the address (RFC 8621 §4.4.2)', async () => {
      // display: adam@example.org, bob@example.net, carol, zed
      assert.deepEqual(await by('from', true), ['m4', 'm2', 'm1', 'm3'])
      assert.deepEqual(await by('from', false), ['m3', 'm1', 'm2', 'm4'])
      // display: alice, alice, bob, zoe@example.org
      const to = await ids({ sort: [{ property: 'to' }, { property: 'receivedAt' }] })
      assert.deepEqual(to, ['m1', 'm2', 'm3', 'm4'])
    })

    it('sorts by base subject, then by the next comparator', async () => {
      assert.deepEqual(
        await ids({ sort: [{ property: 'subject', collation: 'i;ascii-casemap' }] }),
        await by('subject'),
      )
      const subjectThenNewest = [
        { property: 'subject', collation: 'i;unicode-casemap' },
        { property: 'receivedAt', isAscending: false },
      ]
      assert.deepEqual(await ids({ sort: subjectThenNewest }), ['m2', 'm1', 'm3', 'm4'])
    })

    it('sorts by keywords and thread keywords', async () => {
      const seenFirst = await ids({
        sort: [{ property: 'hasKeyword', keyword: '$seen', isAscending: false }, { property: 'receivedAt' }],
      })
      assert.deepEqual(seenFirst, ['m2', 'm4', 'm1', 'm3'])
      const flagged = await ids({
        sort: [
          { property: 'someInThreadHaveKeyword', keyword: '$flagged', isAscending: false },
          { property: 'receivedAt' },
        ],
      })
      assert.deepEqual(flagged, ['m1', 'm2', 'm3', 'm4'])
      const allSeen = await ids({
        sort: [{ property: 'allInThreadHaveKeyword', keyword: '$seen' }, { property: 'receivedAt' }],
      })
      assert.deepEqual(allSeen, ['m1', 'm2', 'm3', 'm4'])
    })

    it('rejects sorts it cannot do', async () => {
      assert.equal(await error({ sort: [{ property: 'preview' }] }), 'unsupportedSort')
      assert.equal(await error({ sort: [{ property: 'subject', collation: 'i;klingon' }] }), 'unsupportedSort')
      // the sort keys are stored case-mapped, so a case-sensitive order cannot be computed
      assert.equal(await error({ sort: [{ property: 'subject', collation: 'i;octet' }] }), 'unsupportedSort')
      assert.equal(await error({ sort: [{ property: 'hasKeyword' }] }), 'invalidArguments')
      assert.equal(await error({ sort: [{ isAscending: true }] }), 'invalidArguments')
      assert.equal(await error({ sort: ['subject'] }), 'invalidArguments')
      assert.equal(await error({ sort: { property: 'subject' } }), 'invalidArguments')
    })
  })

  describe('windowing', () => {
    const all = ['m4', 'm3', 'm2', 'm1']

    it('pages with position and limit and counts the total on request', async () => {
      const [, r] = await query({ position: 1, limit: 2, calculateTotal: true })
      assert.equal(r.position, 1)
      assert.equal(r.total, 4)
      assert.equal(r.canCalculateChanges, true)
      assert.equal(r.limit, undefined)
      assert.deepEqual(await ids({ position: 1, limit: 2 }), all.slice(1, 3))
      assert.equal((await query({}))[1].total, undefined)
      assert.deepEqual(await ids({ position: 4 }), [])
      assert.deepEqual(await ids({ position: 400 }), [])
      assert.deepEqual(await ids({ limit: 0 }), [])
    })

    it('counts a negative position from the end, clamped to 0', async () => {
      const [, r] = await query({ position: -2 })
      assert.equal(r.position, 2)
      assert.deepEqual(await ids({ position: -2 }), all.slice(2))
      assert.equal((await query({ position: -10 }))[1].position, 0)
    })

    it('starts at the anchor plus the offset and ignores position', async () => {
      const [, r] = await query({ anchor: id.m2, anchorOffset: -1, position: 3, limit: 2 })
      assert.equal(r.position, 1)
      assert.deepEqual(await ids({ anchor: id.m2, anchorOffset: -1, limit: 2 }), ['m3', 'm2'])
      assert.deepEqual(await ids({ anchor: id.m2 }), ['m2', 'm1'])
      assert.equal((await query({ anchor: id.m3, anchorOffset: -5 }))[1].position, 0)
      assert.deepEqual(await ids({ anchor: id.m3, anchorOffset: 10 }), [])
      assert.deepEqual(await ids({ anchorOffset: 2 }), all)
      assert.equal(await error({ anchor: 'nope' }), 'anchorNotFound')
      assert.equal(await error({ anchor: id.m3, filter: { inMailbox: box.inbox } }), 'anchorNotFound')
    })

    it('rejects bad window arguments', async () => {
      assert.equal(await error({ limit: -1 }), 'invalidArguments')
      assert.equal(await error({ position: 1.5 }), 'invalidArguments')
      assert.equal(await error({ anchor: 7 }), 'invalidArguments')
      assert.equal(await error({ calculateTotal: 'yes' }), 'invalidArguments')
      assert.equal(await error({ collapseThreads: 1 }), 'invalidArguments')
    })

    it('collapses threads to their first email in the sort', async () => {
      assert.deepEqual(await ids({ collapseThreads: true }), ['m4', 'm3', 'm2'])
      assert.deepEqual(await ids({ collapseThreads: true, sort: [{ property: 'receivedAt' }] }), ['m1', 'm3', 'm4'])
      const [, r] = await query({ collapseThreads: true, calculateTotal: true })
      assert.equal(r.total, 3)
    })
  })
})

describe('Email/query result limit', () => {
  let h: Harness
  before(async () => {
    h = await harness()
    const s = await h.account(BOB.accountId)
    const inbox = (await s.mailboxes()).find((m) => m.name === 'INBOX')
    const w = s.blobWriter()
    await w.write(new Uint8Array(Buffer.from('Subject: many\r\n\r\nx\r\n')))
    const blob = await w.commit()
    const many = Array.from({ length: 1005 }, (_, i) => ({ blob, flags: [], internalDate: T0 + i }))
    await s.append(inbox?.id as never, many, { protocol: 'deliver', session: null })
  })
  after(() => h.close())

  it('clamps the limit to the server maximum and says so', async () => {
    const call = async (args: Json) =>
      only(
        await h.call([['Email/query', { accountId: BOB.accountId, calculateTotal: true, ...args }, 'q']], {
          token: 'bob-token',
        }),
      )
    const big = await call({ limit: 5000 })
    assert.equal(big.limit, 1000)
    assert.equal(big.ids.length, 1000)
    assert.equal(big.total, 1005)
    const unlimited = await call({})
    assert.equal(unlimited.limit, 1000)
    assert.equal(unlimited.ids.length, 1000)
    const tail = await call({ position: 1000 })
    assert.equal(tail.ids.length, 5)
    assert.equal((await call({ limit: 10 })).limit, undefined)
  })
})

describe('Email/queryChanges', () => {
  let h: Harness
  let box: Record<string, string>
  let n = 0
  const deliver = (o: { flags?: string[]; mailbox?: string; replyTo?: number } = {}) =>
    h.deliver(
      raw(
        {
          From: 'x@example.org',
          Subject: o.replyTo ? `Re: note ${o.replyTo}` : `note ${++n}`,
          'Message-ID': `<qc${o.replyTo ? `${++n}r` : n}@example.org>`,
          ...(o.replyTo
            ? { 'In-Reply-To': `<qc${o.replyTo}@example.org>`, References: `<qc${o.replyTo}@example.org>` }
            : {}),
        },
        `body ${n}`,
      ),
      { flags: o.flags ?? [], date: T0 + n * HOUR, ...(o.mailbox ? { mailbox: o.mailbox } : {}) },
    )
  const queries: Json[] = [
    {},
    { filter: { inMailbox: 'inbox' } },
    { filter: { hasKeyword: '$seen' } },
    { filter: { notKeyword: '$seen' }, collapseThreads: true },
    { filter: { someInThreadHaveKeyword: '$flagged' } },
    { filter: { allInThreadHaveKeyword: '$seen' } },
    { collapseThreads: true, sort: [{ property: 'receivedAt' }] },
    { sort: [{ property: 'someInThreadHaveKeyword', keyword: '$seen' }, { property: 'receivedAt' }] },
    { sort: [{ property: 'hasKeyword', keyword: '$flagged', isAscending: false }, { property: 'receivedAt' }] },
    { filter: { subject: 'note' }, sort: [{ property: 'subject' }] },
  ]
  const resolveQuery = (q: Json) => (q.filter?.inMailbox === 'inbox' ? { ...q, filter: { inMailbox: box.inbox } } : q)
  const run = async (q: Json) => only(await h.call([['Email/query', { accountId: A, ...resolveQuery(q) }, 'q']]))
  const changes = async (q: Json, since: string, extra: Json = {}) =>
    (
      await h.call([
        [
          'Email/queryChanges',
          { accountId: A, ...resolveQuery(q), sinceQueryState: since, calculateTotal: true, ...extra },
          'c',
        ],
      ])
    )[0] as Json
  /** The client side of RFC 8620 §5.6: splice out removed, splice in added by index, truncate to total. */
  const apply = (ids: readonly string[], r: Json) => {
    const out = ids.filter((id) => !r.removed.includes(id))
    for (const { id, index } of r.added) out.splice(index, 0, id)
    return out.slice(0, r.total)
  }
  const emailIds = async () => only(await h.call([['Email/query', { accountId: A }, 'q']])).ids as string[]

  before(async () => {
    h = await harness()
    for (let i = 0; i < 4; i++) await deliver({ flags: i % 2 ? ['\\Seen'] : [] })
    const mb = only(await h.call([['Mailbox/get', { accountId: A, ids: null, properties: ['role'] }, 'm']]))
    box = Object.fromEntries((mb.list as Json[]).map((m) => [m.role, m.id]))
  })
  after(() => h.close())

  const steps: [string, () => Promise<unknown>][] = [
    ['delivery', () => deliver({ flags: ['\\Flagged'] })],
    ['reply joining a thread', () => deliver({ replyTo: 1, flags: ['\\Flagged', '\\Seen'] })],
    [
      'keyword change on a thread member',
      async () => {
        const reply = only(await h.call([['Email/query', { accountId: A, filter: { header: ['In-Reply-To'] } }, 'q']]))
        await h.call([['Email/set', { accountId: A, update: { [reply.ids[0]]: { 'keywords/$flagged': null } } }, 's']])
      },
    ],
    [
      'keyword change',
      async () => {
        const [a, b] = await emailIds()
        await h.call([
          [
            'Email/set',
            {
              accountId: A,
              update: { [a as string]: { 'keywords/$seen': true }, [b as string]: { 'keywords/$flagged': true } },
            },
            's',
          ],
        ])
      },
    ],
    [
      'move',
      async () => {
        const id = (await emailIds()).at(-1) as string
        await h.call([
          ['Email/set', { accountId: A, update: { [id]: { mailboxIds: { [box.archive as string]: true } } } }, 's'],
        ])
      },
    ],
    [
      'destroy',
      async () => {
        const id = (await emailIds())[1] as string
        await h.call([['Email/set', { accountId: A, destroy: [id] }, 's']])
      },
    ],
    [
      'IMAP flag change',
      async () => {
        const s = await h.account()
        const inbox = (await s.mailboxes()).find((m) => m.name === 'INBOX')?.id as never
        await s.store(inbox, { ranges: [[1, 0xffff_ffff]] }, { op: 'add', flags: ['\\Seen'] }, null, {
          protocol: 'imap',
          session: null,
        })
      },
    ],
    [
      'several at once',
      async () => {
        await deliver()
        await deliver({ flags: ['\\Seen', '\\Flagged'] })
        const id = (await emailIds()).at(-1) as string
        await h.call([['Email/set', { accountId: A, destroy: [id] }, 's']])
      },
    ],
  ]

  for (const [name, step] of steps)
    it(`brings every cached query up to date after a ${name}`, async () => {
      // one at a time: the server allows maxConcurrentRequests (4) per user, and a store that yields overlaps them
      const old: Json[] = []
      for (const q of queries) old.push(await run(q))
      await step()
      for (const [i, q] of queries.entries()) {
        const before = old[i] as Json
        const [method, r] = await changes(q, before.queryState)
        assert.equal(method, 'Email/queryChanges', JSON.stringify(r))
        const now = await run(q)
        assert.equal(r.oldQueryState, before.queryState)
        assert.equal(r.newQueryState, now.queryState)
        assert.deepEqual(
          r.added.map((a: Json) => a.index),
          r.added.map((a: Json) => a.index).toSorted((x: number, y: number) => x - y),
        )
        assert.deepEqual(apply(before.ids, r), now.ids, `${name}: ${JSON.stringify(q)}`)
      }
    })

  it('reports nothing when nothing changed', async () => {
    const q = await run({})
    const [, r] = await changes({}, q.queryState)
    assert.deepEqual([r.removed, r.added, r.total], [[], [], q.ids.length])
    const [, noTotal] = await changes({}, q.queryState, { calculateTotal: false })
    assert.equal(noTotal.total, undefined)
  })

  it('omits additions past upToId when the query is on immutable properties only', async () => {
    const q = { sort: [{ property: 'receivedAt' }], filter: { minSize: 1 } }
    const old = await run(q)
    await deliver()
    await deliver()
    const upToId = old.ids[1]
    const [, cut] = await changes(q, old.queryState, { upToId })
    const [, full] = await changes(q, old.queryState)
    assert.equal(full.added.length, 2)
    assert.deepEqual(cut.added, [])
    const now = await run(q)
    assert.deepEqual(apply(old.ids, full), now.ids)
  })

  it('ignores upToId when the query is on a mutable property', async () => {
    const q = { sort: [{ property: 'receivedAt' }], filter: { notKeyword: '$answered' } }
    const old = await run(q)
    await deliver()
    const [, r] = await changes(q, old.queryState, { upToId: old.ids[0] })
    assert.deepEqual(
      r.added.map((a: Json) => a.index),
      [old.ids.length],
    )
  })

  it('refuses more changes than maxChanges', async () => {
    const old = await run({})
    await deliver()
    await deliver()
    const [name, r] = await changes({}, old.queryState, { maxChanges: 1 })
    assert.equal(name, 'error')
    assert.equal(r.type, 'tooManyChanges')
    const [ok] = await changes({}, old.queryState, { maxChanges: 2 })
    assert.equal(ok, 'Email/queryChanges')
  })

  it('cannot calculate changes from an unknown or future state', async () => {
    for (const since of ['abc', '-1', '01', '99999999'])
      assert.equal((await changes({}, since))[1].type, 'cannotCalculateChanges', since)
    assert.equal((await changes({}, '0', { maxChanges: -1 }))[1].type, 'invalidArguments')
    const [name, r] = await h.call([['Email/queryChanges', { accountId: A }, 'c']]).then((x) => x[0] as Json)
    assert.equal(name, 'error')
    assert.equal(r.type, 'invalidArguments')
  })
})
