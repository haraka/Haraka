import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { StoreError, type StoreService } from '#store'
import {
  createDeliverService,
  type DeliverServiceOptions,
  type SieveInput,
  type SieveRunner,
  toAddress,
} from '../../src/deliver/index.ts'
import { type PendingMessage, SENDER_AUTH_NOTE } from 'haraka/queue'
import { memoryDirectory, quota } from './support/directory.ts'
import { bodyOf, logger, MESSAGE, makeItem, memoryStore } from './support/harness.ts'

const directory = () =>
  memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@example.com'] },
      { name: 'bob', emails: ['bob@example.com'] },
      { name: 'dave', emails: ['dave@example.com'], disabled: true },
      { name: 'small', emails: ['small@example.com'], quota: quota(10) },
      { name: 'fullcount', emails: ['fullcount@example.com'], quota: quota(null, 0) },
      { name: 'team', emails: ['team@example.com'], kind: 'group', account: null, members: ['alice', 'bob'] },
    ],
    aliases: {
      'both@example.com': ['alice@example.com', 'bob@example.com'],
      'mixed@example.com': ['alice@example.com', 'nobody@example.com'],
      'loop1@example.com': ['loop2@example.com'],
      'loop2@example.com': ['loop1@example.com'],
      'gone@example.com': ['dave@example.com'],
    },
    forwards: { 'fwd@example.com': { targets: ['far@elsewhere.test'], keepCopy: true } },
    domains: [{ name: 'example.com' }],
  })

/** A runner whose script rejects for the accounts in `rejects` with their reasons. */
const sieve = (rejects: Record<string, string | Error>, inputs: SieveInput[] = []): SieveRunner => ({
  script: async (account) => (account === 'none' ? null : { id: 'main', source: 'reject "x";' }),
  run: async (_s, input) => {
    inputs.push(input)
    return [{ action: 'keep' }]
  },
  refusal: async (_s, input) => {
    inputs.push(input)
    const r = rejects[input.account]
    if (r instanceof Error) throw r
    return r === undefined ? null : { action: 'reject', reason: r }
  },
})

function setup(extra: Partial<DeliverServiceOptions> = {}, store: StoreService = memoryStore()) {
  const { log, lines } = logger()
  const service = createDeliverService({ directory: directory(), store, log, now: () => 5000, ...extra })
  const refusal = async (rcpt: string, message: PendingMessage | null = null) => {
    const r = await service.refusal({ rcpt: toAddress(rcpt), message, log })
    return r && `${r.code} ${r.enhanced} ${r.lines.join(' | ')}`
  }
  return { service, refusal, lines, store }
}

const message = (text = MESSAGE): PendingMessage => ({
  mailFrom: toAddress('sender@example.net'),
  chunks: [Buffer.from(text)],
  notes: { rspamd: { score: 1 } },
})

describe('refusal before acceptance (RCPT)', () => {
  it('refuses what delivery would certainly refuse: disabled, loops, a full message count', async () => {
    const { refusal } = setup()
    assert.equal(await refusal('dave@example.com'), '550 5.2.1 <dave@example.com>: mailbox disabled')
    assert.equal(await refusal('gone@example.com'), '550 5.2.1 <dave@example.com>: mailbox disabled')
    assert.match((await refusal('loop1@example.com')) ?? '', /^550 5\.4\.6 /)
    assert.equal(await refusal('fullcount@example.com'), '552 5.2.2 Mailbox full')
  })

  it('gives up early on a wide expansion: the check accepts, delivery decides', async () => {
    const members = Array.from({ length: 500 }, (_, i) => ({
      name: `m${i}`,
      emails: [`m${i}@example.com`],
      disabled: true,
    }))
    const wide = (maxExpansion?: number) => {
      const dir = memoryDirectory({
        principals: members,
        aliases: { 'wide@example.com': members.map((m) => m.emails[0] as string) },
        domains: [{ name: 'example.com' }],
      })
      let lookups = 0
      const resolve = dir.resolveAddress.bind(dir)
      dir.resolveAddress = async (a, sig) => {
        lookups++
        return resolve(a, sig)
      }
      return { ...setup({ directory: dir, ...(maxExpansion && { maxExpansion }) }), lookups: () => lookups }
    }
    const s = wide()
    assert.equal(await s.refusal('wide@example.com'), null)
    assert.ok(s.lookups() <= 110, `${s.lookups()} directory lookups for one RCPT`)
    // past the limit delivery enforces anyway, the refusal is certain
    const capped = wide(50)
    assert.match((await capped.refusal('wide@example.com')) ?? '', /^550 5\.4\.6 .*expansion limit/)
  })

  it('accepts what may still be delivered', async () => {
    const { refusal } = setup()
    for (const rcpt of [
      'alice@example.com',
      'small@example.com',
      'team@example.com',
      'both@example.com',
      'fwd@example.com',
      // unknown addresses are the RCPT existence check's; a deliver_resolve plugin may still take them
      'nobody@example.com',
      'mixed@example.com',
    ])
      assert.equal(await refusal(rcpt), null, rcpt)
  })

  it('a store that is down for the account fails the check (the session then accepts)', async () => {
    const store = memoryStore()
    const broken: StoreService = {
      ...store,
      open: async () => {
        throw new StoreError('STORE_UNAVAILABLE', 'down', { temporary: true })
      },
    }
    await assert.rejects(setup({}, broken).refusal('small@example.com'), /down/)
  })
})

describe('refusal before acceptance (end of DATA)', () => {
  it('a message larger than the room left is refused as mailbox full', async () => {
    const { refusal, service } = setup()
    assert.equal(await refusal('small@example.com', message()), '552 5.2.2 Mailbox full')
    const tiny = 'S: x\r\n\r\n'
    assert.equal(await refusal('small@example.com', message(tiny)), null)
    const out = await service.deliver(makeItem(['small@example.com']), bodyOf(tiny))
    assert.equal(out.get('small@example.com')?.outcome, 'stored')
    assert.equal(await refusal('small@example.com', message(tiny)), '552 5.2.2 Mailbox full')
  })

  it("the recipient's Sieve reject becomes a 550 with its reason, without side effects", async () => {
    const inputs: SieveInput[] = []
    const { refusal } = setup({ sieve: sieve({ alice: 'Not here.\r\nTry bob.' }, inputs) })
    assert.equal(await refusal('alice@example.com', message()), '550 5.7.1 Not here. | Try bob.')
    const input = inputs[0] as SieveInput
    assert.equal(input.autoReply, false)
    assert.equal(input.envelope.from.address, 'sender@example.net')
    assert.equal(input.envelope.to.address, 'alice@example.com')
    assert.deepEqual(input.findings, { rspamd: { score: 1 } })
    assert.equal(new TextDecoder().decode(await new Response(await input.body()).arrayBuffer()), MESSAGE)
    assert.equal(input.index.size, MESSAGE.length)
  })

  it('a message the session streams (`open`, no chunks) is indexed from one pass and re-opened for the script', async () => {
    const inputs: SieveInput[] = []
    // the runner reads the body once for the script, as the real interpreter does
    const { refusal } = setup({
      sieve: {
        ...sieve({}),
        refusal: async (_script, input) => {
          inputs.push(input)
          await new Response(await input.body()).arrayBuffer()
          return { action: 'reject', reason: 'no' }
        },
      },
    })
    let opens = 0
    const streamed: PendingMessage = {
      mailFrom: toAddress('sender@example.net'),
      notes: { rspamd: { score: 1 } },
      size: MESSAGE.length,
      open: async () => {
        opens++
        return new Blob([MESSAGE]).stream()
      },
    }
    assert.equal(await refusal('alice@example.com', streamed), '550 5.7.1 no')
    assert.equal(opens, 2, 'one pass for the index, one for the script')
    const input = inputs[0] as SieveInput
    assert.equal(new TextDecoder().decode(await new Response(await input.body()).arrayBuffer()), MESSAGE)
    assert.equal(input.index.size, MESSAGE.length)
    assert.deepEqual(input.findings, { rspamd: { score: 1 } })
  })

  it('a reason SMTP cannot carry gives way to the default text', async () => {
    const { refusal } = setup({ sieve: sieve({ alice: 'Bin nicht da – später', bob: '\r\n' }) })
    assert.equal(await refusal('alice@example.com', message()), '550 5.7.1 Rejected by the recipient')
    assert.equal(await refusal('bob@example.com', message()), '550 5.7.1 Rejected by the recipient')
  })

  it('refuses an alias only when every account it reaches refuses', async () => {
    assert.equal(await setup({ sieve: sieve({ alice: 'no' }) }).refusal('both@example.com', message()), null)
    const all = setup({ sieve: sieve({ alice: 'no a', bob: 'no b' }) })
    assert.equal(await all.refusal('both@example.com', message()), '550 5.7.1 no a')
  })

  it('a failing script, no script, or a runner without a check means accept', async () => {
    const failing = setup({ sieve: sieve({ alice: new Error('boom') }) })
    assert.equal(await failing.refusal('alice@example.com', message()), null)
    assert.match(failing.lines.join('\n'), /sieve check failed, accepting: boom/)
    const { refusal: _drop, ...noCheck } = sieve({ alice: 'no' })
    assert.equal(await setup({ sieve: noCheck }).refusal('alice@example.com', message()), null)
    const none = setup({ sieve: { ...sieve({ none: 'no' }), script: async () => null } })
    assert.equal(await none.refusal('alice@example.com', message()), null)
  })
})

describe('vacation and unverified senders', () => {
  const unverified = { [SENDER_AUTH_NOTE]: { verified: false, by: null, spf: 'fail' } }

  async function autoReply(notes: Record<string, never> | typeof unverified, extra: Partial<DeliverServiceOptions>) {
    const inputs: SieveInput[] = []
    const { service } = setup({ sieve: sieve({}, inputs), ...extra })
    await service.deliver(makeItem(['alice@example.com'], { notes }), bodyOf())
    return inputs[0]?.autoReply
  }

  it('the Sieve run is told not to reply to an unverified sender unless [dsn] unverified = send', async () => {
    assert.equal(await autoReply(unverified, {}), false)
    assert.equal(await autoReply(unverified, { unverified: () => 'drop' }), false)
    assert.equal(await autoReply(unverified, { unverified: () => 'send' }), true)
    assert.equal(await autoReply({}, {}), true)
  })
})

describe('refusal deduplication (cached store + lazy message loader)', () => {
  it('reuses the cached AccountStore across quota checks instead of reopening per message', async () => {
    const base = memoryStore()
    await base.ensureAccount('small' as never)
    let opens = 0
    const spy: StoreService = {
      ...base,
      open(account, signal) {
        opens++
        return base.open(account, signal)
      },
    }
    const { service, refusal } = setup({}, spy)
    try {
      assert.equal(await refusal('small@example.com'), null)
      assert.equal(await refusal('small@example.com'), null)
      assert.equal(await refusal('small@example.com', message('12345678901')), '552 5.2.2 Mailbox full')
      assert.equal(opens, 1, 'cached account store reused across refusal checks')
    } finally {
      await service.close()
    }
  })

  it('skips calling a lazy PendingMessage loader when no Sieve script exists or quota already refuses', async () => {
    const { log } = logger()
    const base = memoryStore()
    let loads = 0
    const load = async () => {
      loads++
      return message()
    }
    const service = createDeliverService({
      directory: directory(),
      store: base,
      log,
      sieve: { ...sieve({ alice: 'nope' }), script: async (a) => (a === 'alice' ? { id: '1', source: '' } : null) },
      now: () => 5000,
    })
    try {
      // No script for bob -> loader never called
      assert.equal(await service.refusal({ rcpt: toAddress('bob@example.com'), message: load, size: 50, log }), null)
      assert.equal(loads, 0)
      // Over quota for small -> refused before calling loader
      const rQuota = await service.refusal({ rcpt: toAddress('small@example.com'), message: load, size: 50, log })
      assert.equal(rQuota?.code, 552)
      assert.equal(loads, 0)
      // Active script for alice -> loader called once and returns Sieve refusal
      const rSieve = await service.refusal({ rcpt: toAddress('alice@example.com'), message: load, size: 50, log })
      assert.equal(rSieve?.code, 550)
      assert.equal(loads, 1)
    } finally {
      await service.close()
    }
  })
})
