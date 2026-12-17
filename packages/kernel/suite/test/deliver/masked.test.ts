import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { migrate, openSqliteDb, SqlDirectory } from '#auth'
import type { AccountId, DomainName, PrincipalId } from 'haraka/core'
import { createDeliverService, type RecipientOutcome } from '#deliver'
import { createSieveRunner, metadataScriptStore } from '#sieve'
import { uidRange } from '#store'
import { toAddress } from '../../src/deliver/address.ts'
import { maskedKeyword } from '../../src/masked-keyword.ts'
import { logger, makeItem, memoryStore } from './support/harness.ts'

/** Mail to a masked address (Fastmail's MaskedEmail states) through the real directory, Sieve and store. */
const db = openSqliteDb(':memory:')
let now = 1_700_000_000_000
const directory = new SqlDirectory({ db, separators: '+', now: () => now })
const store = memoryStore()
const scripts = metadataScriptStore(store)
const sent: { readonly bytes: Uint8Array }[] = []
const deliverer = createDeliverService({
  directory,
  store,
  log: logger().log,
  now: () => now,
  sieve: createSieveRunner({
    scripts,
    store,
    me: 'mx.example.com',
    send: async (m) => {
      sent.push(m)
    },
  }),
})
let alice: PrincipalId

before(async () => {
  await migrate(db)
  await directory.admin.upsertDomain({ name: 'example.com' as DomainName, tenant: null, kind: 'local' })
  const catchAll = await directory.admin.upsertPrincipal({
    kind: 'individual',
    name: 'catcher',
    tenant: null,
    account: 'catcher' as AccountId,
    emails: ['catcher@example.com'],
    disabled: false,
  })
  await directory.admin.upsertDomain({
    name: 'example.com' as DomainName,
    tenant: null,
    kind: 'local',
    catchAll: catchAll.id,
  })
  alice = (
    await directory.admin.upsertPrincipal({
      kind: 'individual',
      name: 'alice',
      tenant: null,
      account: 'alice' as AccountId,
      emails: ['alice@example.com'],
      disabled: false,
    })
  ).id
})
after(() => db.close())

async function deliver(rcpt: string): Promise<RecipientOutcome> {
  const text = `From: shop@remote.example\r\nTo: ${rcpt}\r\nSubject: hi\r\nMessage-ID: <x@remote.example>\r\n\r\nHello.\r\n`
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text))
      c.close()
    },
  })
  const out = await deliverer.deliver(makeItem([rcpt], { from: 'shop@remote.example' }), body)
  return out.get(rcpt) as RecipientOutcome
}

/** The mailbox and keywords of a stored copy. */
async function where(o: RecipientOutcome): Promise<[string, string[]]> {
  assert.equal(o.outcome, 'stored')
  if (o.outcome !== 'stored') return ['', []]
  const s = await store.open(o.account)
  try {
    for await (const page of s.fetchMeta(o.mailbox.id, uidRange(o.uid, o.uid), ['flags'], {}))
      for (const m of page) return [o.mailbox.name, [...(m.flags ?? [])].map(String)]
  } finally {
    await s.close()
  }
  return [o.mailbox.name, []]
}

const activate = async (source: string) => {
  const s = await scripts.put('alice' as AccountId, 'main', source)
  await scripts.activate('alice' as AccountId, s.id)
}

const masked = async () => directory.masked.create(alice, { createdBy: 'test', state: 'enabled' })
const stateOf = async (id: string) => (await directory.masked.list(alice)).find((m) => m.id === id)

describe('delivery to a masked address', () => {
  it('enabled: Inbox, tagged with its keyword, lastMessageAt', async () => {
    const m = await masked()
    now += 1000
    assert.deepEqual(await where(await deliver(m.email)), ['INBOX', [maskedKeyword(m.id)]])
    assert.equal((await stateOf(m.id))?.lastMessageAt, now)
  })

  it('pending: delivered, and enabled by its first message', async () => {
    const m = await directory.masked.create(alice, { createdBy: 'test' })
    assert.equal(m.state, 'pending')
    assert.deepEqual(await where(await deliver(m.email)), ['INBOX', [maskedKeyword(m.id)]])
    assert.equal((await stateOf(m.id))?.state, 'enabled')
  })

  it('Sieve sees the masked address as the envelope recipient', async () => {
    const m = await masked()
    await activate(
      `require ["envelope", "fileinto", "mailbox"]; if envelope :is "to" "${m.email}" { fileinto :create "Shopping"; }`,
    )
    try {
      assert.deepEqual(await where(await deliver(m.email)), ['Shopping', [maskedKeyword(m.id)]])
      assert.deepEqual(await where(await deliver('alice@example.com')), ['INBOX', []])
    } finally {
      await activate('keep;')
    }
  })

  it('a vacation reply to mail at a masked address comes from it', async () => {
    const m = await masked()
    await activate('require "vacation"; vacation :days 1 "Away.";')
    sent.length = 0
    try {
      await deliver(m.email)
    } finally {
      await activate('keep;')
    }
    assert.equal(sent.length, 1)
    const bytes = new TextDecoder().decode(sent[0]?.bytes)
    assert.match(bytes, new RegExp(`^From: ${m.email.replace('.', '\\.')}\r\n`, 'm'))
    assert.doesNotMatch(bytes, /alice@example\.com/)
  })

  it('disabled: straight to Trash, past filters and auto-replies (Fastmail: "mail is sent straight to trash")', async () => {
    const m = await masked()
    await directory.masked.update(alice, m.id, { state: 'disabled' })
    await activate('require ["fileinto", "mailbox", "vacation"]; vacation "Away."; fileinto :create "Filed";')
    sent.length = 0
    try {
      now += 1000
      assert.deepEqual(await where(await deliver(m.email)), ['Trash', [maskedKeyword(m.id)]])
    } finally {
      await activate('keep;')
    }
    assert.equal(sent.length, 0)
    assert.equal((await stateOf(m.id))?.lastMessageAt, now)
    assert.equal(await deliverer.refusal({ rcpt: toAddress(m.email), message: null, log: logger().log }), null)
  })

  it('deleted: 550 5.1.1 at RCPT and at delivery, never the catch-all; also once destroyed', async () => {
    const updated = await masked()
    await directory.masked.update(alice, updated.id, { state: 'deleted' })
    const destroyed = await masked()
    await directory.masked.destroy(alice, destroyed.id)
    for (const m of [updated, destroyed]) {
      const refused = await deliverer.refusal({ rcpt: toAddress(m.email), message: null, log: logger().log })
      assert.deepEqual([refused?.code, refused?.enhanced], [550, '5.1.1'])
      const o = await deliver(m.email)
      assert.deepEqual(o.outcome === 'rejected' && [o.reply.code, o.reply.enhanced], [550, '5.1.1'])
    }
    assert.equal((await deliver('nobody@example.com')).outcome, 'stored')
  })

  it('a pending address a day old is deleted', async () => {
    const m = await directory.masked.create(alice, { createdBy: 'test' })
    now += 86_400_001
    const refused = await deliverer.refusal({ rcpt: toAddress(m.email), message: null, log: logger().log })
    assert.equal(refused?.enhanced, '5.1.1')
  })
})
