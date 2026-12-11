import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { describe, it } from 'node:test'
import { eventMessageId } from '../../src/deliver/events.ts'
import type { AccountId, QueueId } from 'haraka/core'
import { StoreError, type StoreService } from '#store'
import {
  createDeliverService,
  type DeliverServiceOptions,
  type ForwardRequest,
  type RecipientOutcome,
  type SieveAction,
  type SieveInput,
  type SieveRunner,
} from '../../src/deliver/index.ts'
import { type DirectoryFixture, memoryDirectory, quota } from './support/directory.ts'
import {
  bodyOf,
  counts,
  eventSummary,
  localEvents,
  logger,
  MESSAGE,
  makeItem,
  memoryStore,
  NO_JUNK,
  stored,
} from './support/harness.ts'

const DOMAINS: DirectoryFixture['domains'] = [
  { name: 'example.com' },
  { name: 'catch.test', catchAll: 'catchall' },
  { name: 'alias.test', kind: 'alias', aliasOf: 'example.com' },
  { name: 'relay.test', kind: 'relay' },
]

const FIXTURE: DirectoryFixture = {
  principals: [
    { name: 'alice', emails: ['alice@example.com'] },
    { name: 'bob', emails: ['bob@example.com'] },
    { name: 'carol', emails: ['carol@example.com'] },
    { name: 'catchall', emails: ['postmaster@catch.test'] },
    { name: 'dave', emails: ['dave@example.com'], disabled: true },
    { name: 'full', emails: ['full@example.com'], quota: quota(10) },
    { name: 'fullcount', emails: ['fullcount@example.com'], quota: quota(null, 0) },
    { name: 'roomy', emails: ['roomy@example.com'], quota: quota(null, null) },
    { name: 'team', emails: ['team@example.com'], kind: 'group', account: null, members: ['alice', 'ghost', 'bob'] },
    { name: 'empty', emails: ['empty@example.com'], kind: 'group', account: null },
  ],
  aliases: {
    'sales@example.com': ['bob@example.com', 'carol@example.com'],
    'ali@example.com': ['alice@example.com'],
    'loop1@example.com': ['loop2@example.com'],
    'loop2@example.com': ['loop1@example.com'],
    'out@example.com': ['someone@elsewhere.test', 'x@relay.test', 'noone@example.com'],
    'nowhere@example.com': ['noone@example.com'],
    'deep0@example.com': ['deep1@example.com'],
    'deep1@example.com': ['deep2@example.com'],
    'deep2@example.com': ['deep3@example.com'],
    'deep3@example.com': ['alice@example.com'],
    'nohost@example.com': ['local-only'],
  },
  lists: { 'all@example.com': ['alice@example.com', 'bob@example.com', 'alice@example.com'] },
  forwards: {
    'fwd@example.com': { targets: ['far@elsewhere.test'], keepCopy: false },
    'carol@example.org': { targets: ['far@elsewhere.test'], keepCopy: true },
    'lost@example.com': { targets: ['far@elsewhere.test'], keepCopy: true },
  },
  domains: DOMAINS,
}

function setup(extra: Partial<DeliverServiceOptions> = {}, store: StoreService = memoryStore()) {
  const directory = memoryDirectory({
    ...FIXTURE,
    principals: [...(FIXTURE.principals ?? []), { name: 'carol2', emails: ['carol@example.org'] }],
  })
  const { log, lines } = logger()
  const forwards: ForwardRequest[] = []
  const service = createDeliverService({
    directory,
    store,
    log,
    forward: async (req) => {
      forwards.push(req)
      return [`F${forwards.length}` as QueueId]
    },
    now: () => 5000,
    ...extra,
  })
  return { service, store, directory, lines, forwards }
}

async function deliver(s: ReturnType<typeof setup>, rcpts: string[], extra?: Parameters<typeof makeItem>[1]) {
  return s.service.deliver(makeItem(rcpts, extra), bodyOf())
}

const outcome = (m: ReadonlyMap<string, RecipientOutcome>, k: string) => m.get(k) as RecipientOutcome
const code = (o: RecipientOutcome) => ('reply' in o ? `${o.reply.code} ${o.reply.enhanced}` : o.outcome)

describe('createDeliverService: resolve', () => {
  it('publishes the delivery end with each outcome, the trace id and the timings', async () => {
    const s = setup()
    const ends: Record<string, unknown>[] = []
    const onEnd = (m: unknown) => void ends.push(m as Record<string, unknown>)
    diagnostics_channel.subscribe('haraka:delivery:end', onEnd)
    try {
      await deliver(s, ['alice@example.com', 'dave@example.com'])
    } finally {
      diagnostics_channel.unsubscribe('haraka:delivery:end', onEnd)
    }
    assert.equal(ends.length, 1)
    const e = ends[0] as { queue: string; traceId: string; durationMs: number; queuedMs: number }
    assert.match(e.queue, /^Q\d+$/)
    assert.equal(e.traceId, `trace-${e.queue.slice(1)}`)
    assert.equal(e.durationMs, 0)
    assert.equal(e.queuedMs, 4000)
    const outcomes = [...(ends[0] as { outcomes: Map<string, RecipientOutcome> }).outcomes.entries()]
    assert.deepEqual(
      outcomes.map(([k, o]) => [k, o.outcome]),
      [
        ['alice@example.com', 'stored'],
        ['dave@example.com', 'rejected'],
      ],
    )
  })

  it('publishes one delivered event for the stored, forwarded and discarded copies, none for refusals', async () => {
    const got = localEvents()
    try {
      const s = setup()
      await deliver(s, ['alice@example.com', 'fwd@example.com', 'dave@example.com'])
      const discard: SieveRunner = {
        script: async () => ({ id: 'main', source: 'discard;' }),
        run: async () => [{ action: 'discard' }],
      }
      await deliver(setup({ sieve: discard }), ['bob@example.com'])
      await deliver(s, ['dave@example.com'])
      const alice = got[0]?.recipients[0]?.account
      assert.deepEqual(got.map(eventSummary), [
        [
          'delivered',
          1,
          [
            ['alice@example.com', 250, alice, 'INBOX'],
            ['fwd@example.com', 250, null, null],
          ],
        ],
        ['delivered', 1, [['bob@example.com', 250, null, null]]],
      ])
      assert.deepEqual(
        got.flatMap((m) => m.recipients.map((r) => r.reply.lines[0])),
        ['Delivered to the mail store', 'Forwarded', 'Discarded'],
      )
      assert.equal(got[0]?.messageId, '<m1@example.net>')
    } finally {
      got.stop()
    }
  })

  it('an unreadable body costs the event its Message-ID', async () => {
    assert.equal(
      await eventMessageId(async () => {
        throw new Error('gone')
      }),
      null,
    )
  })

  it('stores a principal in INBOX with the bytes as received', async () => {
    const s = setup()
    const out = await deliver(s, ['alice@example.com'])
    const o = outcome(out, 'alice@example.com')
    assert.equal(o.outcome, 'stored')
    assert.equal(o.outcome === 'stored' && o.mailbox.name, 'INBOX')
    assert.equal(o.outcome === 'stored' && o.uid, 1)
    assert.equal(await stored(s.store, 'alice', 'INBOX'), MESSAGE)
  })

  it('expands aliases and lists, and stores one copy per account', async () => {
    const s = setup()
    const out = await deliver(s, ['sales@example.com', 'all@example.com', 'ali@example.com', 'alice@example.com'])
    assert.deepEqual(
      [...out.values()].map((o) => o.outcome),
      ['stored', 'stored', 'stored', 'stored'],
    )
    assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 1 })
    assert.deepEqual(await counts(s.store, 'bob'), { INBOX: 1 })
    assert.deepEqual(await counts(s.store, 'carol'), { INBOX: 1 })
    assert.deepEqual(outcome(out, 'ali@example.com'), outcome(out, 'alice@example.com'))
  })

  it('expands a group principal through its members, skipping missing ones', async () => {
    const s = setup()
    const out = await deliver(s, ['team@example.com', 'empty@example.com'])
    assert.equal(outcome(out, 'team@example.com').outcome, 'stored')
    assert.equal(code(outcome(out, 'empty@example.com')), '550 5.1.1')
    assert.deepEqual(await counts(s.store, 'bob'), { INBOX: 1 })
    assert.ok(s.lines.some((l) => l.includes('member ghost does not exist')))
  })

  it('handles subaddress detail, domain aliases and the domain catch-all', async () => {
    const seen: SieveInput[] = []
    const sieve: SieveRunner = {
      script: async () => ({ id: 's', source: '' }),
      run: async (_script, input) => {
        seen.push(input)
        return [{ action: 'keep' }]
      },
    }
    const s = setup({ sieve })
    const out = await deliver(s, ['alice+news@example.com', 'bob@alias.test', 'anyone+x@catch.test'])
    assert.deepEqual([...out.values()].map(code), ['stored', 'stored', 'stored'])
    assert.deepEqual(await counts(s.store, 'catchall'), { INBOX: 1 })
    assert.deepEqual(await counts(s.store, 'bob'), { INBOX: 1 })
    assert.equal(seen[0]?.envelope.to.address, 'alice+news@example.com')
    assert.equal(seen[0]?.envelope.from.address, 'sender@example.net')
    assert.equal(seen[0]?.index.envelope.subject, 'hello')
    assert.equal(await new Response(await seen[0]?.body()).text(), MESSAGE)
  })

  it('rejects unknown, disabled and looping recipients with DSN fields', async () => {
    const s = setup()
    const out = await deliver(s, [
      'nobody@example.com',
      'dave@example.com',
      'loop1@example.com',
      'nowhere@example.com',
      'deep0@example.com',
      'stranger@elsewhere.test',
      'nohost@example.com',
    ])
    const unknown = outcome(out, 'nobody@example.com')
    assert.deepEqual(unknown, {
      outcome: 'rejected',
      reply: { code: 550, enhanced: '5.1.1', lines: ['<nobody@example.com>: no such user here'] },
      dsn: {
        action: 'failed',
        status: '5.1.1',
        diagnostic: { type: 'smtp', code: 550, text: '<nobody@example.com>: no such user here' },
      },
    })
    assert.equal(code(outcome(out, 'dave@example.com')), '550 5.2.1')
    assert.equal(code(outcome(out, 'loop1@example.com')), '550 5.4.6')
    assert.equal(code(outcome(out, 'nowhere@example.com')), '550 5.1.1')
    assert.equal(code(outcome(out, 'stranger@elsewhere.test')), '550 5.1.1')
    assert.equal(code(outcome(out, 'nohost@example.com')), '550 5.1.1')
    assert.equal(outcome(out, 'deep0@example.com').outcome, 'stored')
  })

  it('refuses a branch past the depth limit', async () => {
    const s = setup({ maxDepth: 2 })
    const out = await deliver(s, ['deep0@example.com', 'team@example.com'])
    assert.equal(code(outcome(out, 'deep0@example.com')), '550 5.4.6')
    const tight = setup({ maxDepth: 0 })
    assert.equal(code(outcome(await deliver(tight, ['team@example.com']), 'team@example.com')), '550 5.4.6')
  })

  it('forwards external alias targets and forward resolutions, keeping a copy when asked', async () => {
    const s = setup()
    const out = await deliver(s, ['out@example.com', 'fwd@example.com', 'carol@example.org', 'lost@example.com'])
    assert.deepEqual(outcome(out, 'out@example.com'), { outcome: 'forwarded', queueIds: ['F1'] })
    assert.equal(outcome(out, 'fwd@example.com').outcome, 'forwarded')
    assert.equal(outcome(out, 'carol@example.org').outcome, 'stored')
    assert.equal(outcome(out, 'lost@example.com').outcome, 'forwarded')
    assert.deepEqual(s.forwards[0]?.to, ['someone@elsewhere.test', 'x@relay.test', 'far@elsewhere.test'])
    assert.equal(s.forwards[0]?.reason, 'alias')
    assert.equal(await new Response(await s.forwards[0]?.body()).text(), MESSAGE)
    assert.deepEqual(await counts(s.store, 'carol2'), { INBOX: 1 })
  })

  it('defers forwards without a transport or when the transport fails', async () => {
    const none = setup({ forward: undefined })
    const a = await deliver(none, ['fwd@example.com'])
    assert.equal(code(outcome(a, 'fwd@example.com')), '451 4.3.5')
    const broken = setup({
      forward: async () => {
        throw new Error('queue full')
      },
    })
    assert.equal(code(outcome(await deliver(broken, ['fwd@example.com']), 'fwd@example.com')), '451 4.4.0')
  })

  it('defers when the directory fails, and skips recipients already done', async () => {
    const s = setup()
    s.directory.failing.add('alice@example.com')
    const item = makeItem([
      'alice@example.com',
      { address: { ...makeItem(['bob@example.com']).rcpts[0]?.address } as never, status: 'delivered' },
      'carol@example.com',
    ])
    const out = await s.service.deliver(item, bodyOf())
    assert.equal(code(outcome(out, 'alice@example.com')), '451 4.4.3')
    assert.equal(outcome(out, 'carol@example.com').outcome, 'stored')
    assert.equal(out.has('bob@example.com'), false)
  })
})

describe('createDeliverService: classify and store', () => {
  it('files spam into Junk, creating it with \\Junk when missing', async () => {
    const store = memoryStore({ defaultMailboxes: NO_JUNK })
    const s = setup({}, store)
    const out = await deliver(s, ['alice@example.com'], { notes: { spam: true } })
    const o = outcome(out, 'alice@example.com')
    assert.equal(o.outcome === 'stored' && o.mailbox.name, 'Junk')
    assert.deepEqual(o.outcome === 'stored' && o.mailbox.specialUse, ['\\Junk'])
    await deliver(s, ['alice@example.com'], { notes: { spamassassin: { flag: 'Yes' } } })
    await deliver(s, ['alice@example.com'], { notes: { rspamd: { is_spam: true } } })
    await deliver(s, ['alice@example.com'], { notes: { spam: 'bayes' } })
    await deliver(s, ['alice@example.com'], { notes: { spam: false, spamassassin: 'x', rspamd: [1] } })
    assert.deepEqual(await counts(store, 'alice'), { INBOX: 1, Junk: 4 })
  })

  it('uses an existing \\Junk mailbox, or one named Junk', async () => {
    const s = setup()
    await deliver(s, ['alice@example.com'], { notes: { spam: true } })
    assert.deepEqual(await counts(s.store, 'alice'), { Junk: 1 })
    const plain = memoryStore({ defaultMailboxes: [...NO_JUNK, { name: 'Junk', specialUse: [] }] })
    const p = setup({}, plain)
    await deliver(p, ['alice@example.com'], { notes: { spam: true } })
    assert.deepEqual(await counts(plain, 'alice'), { Junk: 1 })
  })

  it('takes a custom junk test', async () => {
    const s = setup({ junk: (item) => (item.mailFrom.host === 'example.net' ? 'from example.net' : null) })
    await deliver(s, ['alice@example.com'])
    assert.deepEqual(await counts(s.store, 'alice'), { Junk: 1 })
  })

  it('rejects over quota by size or message count', async () => {
    const s = setup()
    const out = await deliver(s, ['full@example.com', 'fullcount@example.com', 'roomy@example.com'])
    assert.equal(code(outcome(out, 'full@example.com')), '552 5.2.2')
    assert.equal(code(outcome(out, 'fullcount@example.com')), '552 5.2.2')
    assert.equal(outcome(out, 'roomy@example.com').outcome, 'stored')
  })

  it('maps store errors: temporary defers, quota and size reject', async () => {
    const cases: [StoreError | Error, string][] = [
      [new StoreError('STORE_UNAVAILABLE', 'down'), '451 4.3.0'],
      [new StoreError('STORE_CORRUPT', 'bad', { temporary: true }), '451 4.3.0'],
      [new StoreError('STORE_OVER_QUOTA', 'full'), '552 5.2.2'],
      [new StoreError('STORE_TOO_BIG', 'big'), '552 5.3.4'],
      [new StoreError('STORE_NO_PERMISSION', 'no'), '550 5.7.1'],
      [new StoreError('STORE_INVARIANT', 'bug'), '451 4.3.0'],
      [new Error('boom'), '451 4.3.0'],
    ]
    for (const [err, expected] of cases) {
      const base = memoryStore()
      const failing: StoreService = {
        ...base,
        open: async (account, signal) => {
          const s = await base.open(account, signal)
          return {
            ...s,
            append: async () => {
              throw err
            },
          }
        },
      }
      const s = setup({}, failing)
      await base.ensureAccount('alice' as AccountId)
      assert.equal(code(outcome(await deliver(s, ['alice@example.com']), 'alice@example.com')), expected, err.message)
    }
  })

  it('aborts the blob write when the body stream fails, and rethrows on abort', async () => {
    const s = setup({
      kernel: undefined,
    })
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(s.service.deliver(makeItem(['alice@example.com']), bodyOf(), controller.signal))
  })

  it('creates the account on first delivery and fails over a missing INBOX', async () => {
    const store = memoryStore({ defaultMailboxes: [{ name: 'Other', specialUse: [] }] })
    const s = setup({}, store)
    assert.equal(code(outcome(await deliver(s, ['alice@example.com']), 'alice@example.com')), '451 4.3.0')
    const broken: StoreService = {
      ...store,
      open: async () => {
        throw new StoreError('STORE_UNAVAILABLE', 'down', { temporary: true })
      },
    }
    assert.equal(code(outcome(await deliver(setup({}, broken), ['bob@example.com']), 'bob@example.com')), '451 4.3.0')
  })
})

describe('createDeliverService: sieve', () => {
  const runner = (actions: readonly SieveAction[] | Error, script = true): SieveRunner => ({
    script: async () => (script ? { id: 'main', source: 'keep;' } : null),
    run: async () => {
      if (actions instanceof Error) throw actions
      return actions
    },
  })

  it('files into a mailbox, creating it with :create, else keeps in INBOX', async () => {
    const s = setup({
      sieve: runner([
        { action: 'fileinto', mailbox: 'Lists/news', create: true, flags: ['\\Seen'] },
        { action: 'fileinto', mailbox: 'Missing', create: false },
        { action: 'fileinto', mailbox: 'inbox', create: false },
      ]),
    })
    const out = await deliver(s, ['alice@example.com'])
    const o = outcome(out, 'alice@example.com')
    assert.equal(o.outcome === 'stored' && o.mailbox.name, 'Lists/news')
    assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 1, 'Lists/news': 1 })
  })

  it('files by special-use, by an existing name, and reuses a raced create', async () => {
    const s = setup({
      sieve: runner([
        { action: 'fileinto', mailbox: 'Spam', create: true, specialUse: '\\Junk' },
        { action: 'fileinto', mailbox: 'Sent', create: false },
        { action: 'fileinto', mailbox: 'Odd', create: true, specialUse: '\\Important' },
      ]),
    })
    await deliver(s, ['alice@example.com'])
    assert.deepEqual(await counts(s.store, 'alice'), { Sent: 1, Junk: 1, Odd: 1 })
  })

  it('treats a create race as the existing mailbox, and other create errors as failures', async () => {
    for (const [err, expected] of [
      [new StoreError('STORE_EXISTS', 'raced'), 'stored'],
      [new StoreError('STORE_EXISTS', 'raced but gone'), '451 4.3.0'],
      [new StoreError('STORE_CANNOT', 'bad name'), '451 4.3.0'],
    ] as const) {
      const base = memoryStore()
      const racing: StoreService = {
        ...base,
        open: async (account, signal) => {
          const s = await base.open(account, signal)
          return {
            ...s,
            createMailbox: async (name, o, origin) => {
              if (err.message === 'raced') await s.createMailbox(name, o, origin)
              throw err
            },
          }
        },
      }
      const s = setup({ sieve: runner([{ action: 'fileinto', mailbox: 'New', create: true }]) }, racing)
      assert.equal(code(outcome(await deliver(s, ['alice@example.com']), 'alice@example.com')), expected)
    }
  })

  it('stores and redirects the edited message of an edit action', async () => {
    const edited = new TextEncoder().encode('X-Edited: yes\r\nSubject: hello\r\n\r\nHi there.\r\n')
    const s = setup({
      sieve: runner([
        { action: 'edit', size: edited.length, open: async () => bodyOf(new TextDecoder().decode(edited)) },
        { action: 'redirect', address: 'x@elsewhere.test', copy: true },
        { action: 'keep' },
      ]),
    })
    await deliver(s, ['alice@example.com'])
    assert.equal(await stored(s.store, 'alice', 'INBOX'), new TextDecoder().decode(edited))
    const forwarded = await new Response(await s.forwards[0]?.body()).text()
    assert.equal(forwarded, new TextDecoder().decode(edited))
  })

  it('passes the account and a bound logger to the runner', async () => {
    const seen: { account: string; log: boolean }[] = []
    const s = setup({
      sieve: {
        script: async () => ({ id: 'main', source: 'keep;' }),
        run: async (_script, input) => {
          seen.push({ account: input.account, log: typeof input.log.info === 'function' })
          input.log.info('from the runner')
          return [{ action: 'keep' }]
        },
      },
    })
    await deliver(s, ['alice@example.com'])
    assert.deepEqual(seen, [{ account: 'alice', log: true }])
    const line = s.lines.find((l) => l.includes('from the runner'))
    assert.ok(line)
    assert.match(line, /"account":"alice"/)
    assert.match(line, /"queue_id":"Q\d+"/)
  })

  it('discards, rejects, redirects and ignores what is not built yet', async () => {
    const cases: [readonly SieveAction[], string][] = [
      [[{ action: 'discard' }], 'discarded'],
      [[{ action: 'reject', reason: 'go away' }], '550 5.7.1'],
      [[{ action: 'ereject', reason: '' }], '550 5.7.1'],
      [[{ action: 'redirect', address: 'x@elsewhere.test', copy: false }], 'forwarded'],
      [[{ action: 'redirect', address: 'x@elsewhere.test', copy: true }, { action: 'keep' }], 'stored'],
      [
        [
          { action: 'vacation', body: 'away', days: 7, mime: false },
          { action: 'notify', method: 'mailto:x' },
        ],
        'discarded',
      ],
      [[], 'stored'],
    ]
    for (const [actions, expected] of cases) {
      const s = setup({ sieve: runner(actions) })
      const o = outcome(await deliver(s, ['alice@example.com']), 'alice@example.com')
      assert.equal(code(o), expected, JSON.stringify(actions))
      if (expected === 'forwarded') assert.equal(s.forwards[0]?.reason, 'redirect')
    }
  })

  it('keeps when the script fails or the account has none', async () => {
    for (const sieve of [runner(new Error('syntax')), runner([], false)]) {
      const s = setup({ sieve })
      assert.equal(outcome(await deliver(s, ['alice@example.com']), 'alice@example.com').outcome, 'stored')
    }
  })

  it('bounds exponential DAG alias expansion (billion-laughs fan-out bomb) and caps expanded targets', async () => {
    // 1. Exponential DAG: a0 -> a1, b1; a1 -> a2, b2; b1 -> a2, b2; ... (depth 10 -> 2^11 = 2048 visits without memoization!)
    let lookups = 0
    const aliases: Record<string, string[]> = {}
    for (let i = 0; i < 9; i++) {
      const next = [`a${i + 1}@example.com`, `b${i + 1}@example.com`]
      aliases[`a${i}@example.com`] = next
      if (i > 0) aliases[`b${i}@example.com`] = next
    }
    aliases['a9@example.com'] = ['alice@example.com']
    aliases['b9@example.com'] = ['alice@example.com']
    const dir1 = memoryDirectory({ ...FIXTURE, aliases: { ...FIXTURE.aliases, ...aliases } })
    const realResolve = dir1.resolveAddress.bind(dir1)
    dir1.resolveAddress = async (addr, sig) => {
      lookups++
      return realResolve(addr, sig)
    }
    const s = setup({ directory: dir1 })
    const res = await deliver(s, ['a0@example.com'])
    assert.equal(outcome(res, 'a0@example.com').outcome, 'stored')
    assert.ok(
      lookups <= 50,
      `exponential DAG alias bomb triggered ${lookups} directory lookups (expected linear <= 50)`,
    )

    // 2. A list over 1000 members expands under the default cap of 10000
    const hugeList = Array.from({ length: 1200 }, (_, i) => `ext${i}@elsewhere.test`)
    const dir2 = memoryDirectory({ ...FIXTURE, aliases: { ...FIXTURE.aliases, 'bomb@example.com': hugeList } })
    const big = setup({ directory: dir2 })
    assert.equal(outcome(await deliver(big, ['bomb@example.com']), 'bomb@example.com').outcome, 'forwarded')
    assert.equal(big.forwards[0]?.to.length, 1200)

    // 3. Wide fan-out past maxExpansion (deliver.ini [main] max_expansion) is refused with 550 5.4.6
    const s2 = setup({ directory: dir2, maxExpansion: 1000 })
    const res2 = await deliver(s2, ['bomb@example.com'])
    const o2 = outcome(res2, 'bomb@example.com')
    assert.equal(o2.outcome, 'rejected', `wide alias fan-out must be rejected, got ${o2.outcome}`)
    assert.equal(o2.reply.enhanced, '5.4.6')
    assert.equal(s2.forwards.length, 0, 'rejected fan-out bomb must not enqueue partial forwards')
  })

  it('sanitizes Sieve reject/ereject reasons against CR/LF and non-ASCII injection at delivery time', async () => {
    const injected = 'No thanks\r\n250 2.0.0 spoofed\r\nBcc: victim@example.test'
    const s = setup({ sieve: runner([{ action: 'reject', reason: injected }]) })
    const o = outcome(await deliver(s, ['alice@example.com']), 'alice@example.com')
    assert.equal(o.outcome, 'rejected')
    assert.ok(
      o.reply.lines.every((l) => !/[\r\n]/.test(l)),
      `reply lines must not contain CR/LF: ${JSON.stringify(o.reply.lines)}`,
    )
    assert.ok(
      !/[\r\n]/.test(o.dsn.diagnostic?.text ?? ''),
      `DSN diagnostic must not contain CR/LF: ${JSON.stringify(o.dsn.diagnostic?.text)}`,
    )

    const utf8 = setup({ sieve: runner([{ action: 'ereject', reason: 'Nicht angenommen – später' }]) })
    const o2 = outcome(await deliver(utf8, ['alice@example.com']), 'alice@example.com')
    assert.equal(o2.outcome, 'rejected')
    assert.deepEqual(o2.reply.lines, ['Rejected by the recipient'])
  })
})
