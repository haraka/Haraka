import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DirectoryBackend } from '#auth'
import type { QueueId } from 'haraka/core'
import {
  createDeliverService,
  type ListDelivery,
  type MailingLists,
  type RecipientOutcome,
} from '../../src/deliver/index.ts'
import { memoryDirectory } from './support/directory.ts'
import { bodyOf, counts, logger, makeItem, memoryStore } from './support/harness.ts'

const DOMAINS = [{ name: 'example.com' }]

/** `<list>-subscribe@` as the SQL and LDAP directories resolve it: the list, marked as a command address. */
function withCommandAddresses(dir: DirectoryBackend): DirectoryBackend {
  return {
    ...dir,
    async resolveAddress(address) {
      const m = /^(.+)-subscribe(@.+)$/.exec(address.toLowerCase())
      const r = m ? await dir.resolveAddress(`${m[1]}${m[2]}`) : null
      if (r?.type === 'list') return { ...r, detail: 'subscribe', commandAddress: true }
      return dir.resolveAddress(address)
    },
  }
}

function setup(lists: MailingLists | undefined) {
  const directory = memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@example.com'] },
      { name: 'bob', emails: ['bob@example.com'] },
    ],
    lists: {
      'team@example.com': ['alice@example.com', 'bob@example.com'],
      'plain@example.com': ['alice@example.com'],
    },
    aliases: { 'both@example.com': ['plain-subscribe@example.com', 'bob@example.com'] },
    domains: DOMAINS,
  })
  const store = memoryStore()
  const { log } = logger()
  const service = createDeliverService({
    directory: withCommandAddresses(directory),
    store,
    log,
    lists: () => lists,
    now: () => 5000,
  })
  return { service, store }
}

function recorder(outcome: RecipientOutcome | Error): MailingLists & { got: ListDelivery[]; bodies: string[] } {
  const got: ListDelivery[] = []
  const bodies: string[] = []
  return {
    got,
    bodies,
    async has(id) {
      return id === 'team@example.com'
    },
    async receive(d) {
      got.push(d)
      bodies.push(await new Response(await d.body()).text())
      if (outcome instanceof Error) throw outcome
      return outcome
    },
  }
}

const FORWARDED: RecipientOutcome = { outcome: 'forwarded', queueIds: ['L1' as QueueId] }

describe('createDeliverService: mailing lists', () => {
  it('hands a mailing list its post whole instead of storing copies for its members', async () => {
    const lists = recorder(FORWARDED)
    const s = setup(lists)
    const out = await s.service.deliver(makeItem(['team@example.com']), bodyOf())
    assert.deepEqual(out.get('team@example.com'), FORWARDED)
    assert.equal(lists.got.length, 1)
    const d = lists.got[0] as ListDelivery
    assert.equal(d.detail, null)
    assert.equal(d.list.id, 'team@example.com')
    assert.deepEqual(d.members, ['alice@example.com', 'bob@example.com'])
    assert.match(lists.bodies[0] as string, /Subject: hello/)
    await assert.rejects(counts(s.store, 'alice'), { code: 'STORE_NO_MAILBOX' })
  })

  it('passes a command subaddress, once per list and subaddress', async () => {
    const lists = recorder({ outcome: 'discarded', reason: 'command' })
    const s = setup(lists)
    const out = await s.service.deliver(
      makeItem(['team+Subscribe@example.com', 'TEAM+subscribe@example.com', 'team@example.com']),
      bodyOf(),
    )
    assert.deepEqual(
      lists.got.map((d) => d.detail),
      ['subscribe', null],
    )
    assert.equal(out.get('TEAM+subscribe@example.com')?.outcome, 'discarded')
  })

  it('takes a command address (team-subscribe@) for a mailing list; a plain list has none and refuses it at RCPT TO', async () => {
    const lists = recorder({ outcome: 'discarded', reason: 'command' })
    const s = setup(lists)
    const { log } = logger()
    const out = await s.service.deliver(
      makeItem(['team-subscribe@example.com', 'plain-subscribe@example.com']),
      bodyOf(),
    )
    assert.deepEqual(
      lists.got.map((d) => d.detail),
      ['subscribe'],
    )
    const plain = out.get('plain-subscribe@example.com') as Extract<RecipientOutcome, { outcome: 'rejected' }>
    assert.equal(`${plain.reply.code} ${plain.reply.enhanced}`, '550 5.1.1')
    const rcpt = (address: string) => makeItem([address]).rcpts[0]?.address as never
    const refused = await s.service.refusal({ rcpt: rcpt('plain-subscribe@example.com'), message: null, log })
    assert.equal(`${refused?.code} ${refused?.enhanced}`, '550 5.1.1')
    // as an alias target it is one failed branch of several
    assert.equal(await s.service.refusal({ rcpt: rcpt('both@example.com'), message: null, log }), null)
    assert.equal(
      (await s.service.deliver(makeItem(['both@example.com']), bodyOf())).get('both@example.com')?.outcome,
      'stored',
    )
  })

  it('expands a list the lists service does not know, and every list without the service', async () => {
    for (const lists of [recorder(FORWARDED), undefined]) {
      const s = setup(lists)
      const out = await s.service.deliver(makeItem([lists ? 'plain@example.com' : 'team@example.com']), bodyOf())
      assert.equal([...out.values()][0]?.outcome, 'stored')
      assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 1 })
    }
  })

  it('defers when the lists service fails', async () => {
    const s = setup(recorder(new Error('db down')))
    const out = await s.service.deliver(makeItem(['team@example.com']), bodyOf())
    const o = out.get('team@example.com') as Extract<RecipientOutcome, { outcome: 'deferred' }>
    assert.equal(`${o.reply.code} ${o.reply.enhanced}`, '451 4.3.0')
  })

  it('leaves the SMTP-time check to the list', async () => {
    const s = setup(recorder(FORWARDED))
    const { log } = logger()
    const rcpt = makeItem(['team@example.com']).rcpts[0]?.address
    assert.equal(await s.service.refusal({ rcpt: rcpt as never, message: null, log }), null)
  })
})
