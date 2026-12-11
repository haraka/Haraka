import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Address } from 'haraka/core'
import { defaultRoute, directoryRoute } from '../../src/jmap/index.ts'
import { harness, type Json, only, track } from './support.ts'

const rcpt = (email: string) => ({ user: email.split('@')[0], host: email.split('@')[1] }) as unknown as Address

test('directoryRoute: local and alias domains stay here, relay and unknown domains leave by MX', async () => {
  const kinds: Record<string, string> = { 'local.example': 'local', 'alias.example': 'alias', 'relay.example': 'relay' }
  const route = directoryRoute(async (d) => (kinds[d] ? { kind: kinds[d] as string } : null))
  assert.deepEqual(await route(rcpt('a@Local.Example')), {
    class: 'local',
    domain: 'local.example',
    transport: 'store',
    relay: null,
  })
  assert.equal((await route(rcpt('a@alias.example'))).class, 'local')
  assert.deepEqual(await route(rcpt('a@relay.example')), {
    class: 'remote',
    domain: 'relay.example',
    transport: 'smtp',
    relay: null,
  })
  assert.equal((await route(rcpt('a@else.example'))).class, 'remote')
  assert.equal((await defaultRoute(rcpt('a@local.example'))).class, 'remote')
})

test("EmailSubmission enqueues each recipient with the route's destination", async () => {
  const h = await harness({
    server: { route: directoryRoute(async (d) => (d === 'example.com' ? { kind: 'local' } : null)) },
  })
  track(h.close)
  const A = 'acc-alice'
  const drafts = (only(await h.call([['Mailbox/get', { accountId: A, ids: null }, 'm']])).list as Json[]).find(
    (m) => m.role === 'drafts',
  ).id
  const me = only(await h.call([['Identity/get', { accountId: A }, 'i']])).list[0]
  await h.call([
    [
      'Email/set',
      {
        accountId: A,
        create: {
          d: {
            mailboxIds: { [drafts]: true },
            from: [{ email: 'alice@example.com' }],
            to: [{ email: 'bob@example.com' }, { email: 'dave@remote.example' }],
            subject: 'route',
            textBody: [{ partId: 't', type: 'text/plain' }],
            bodyValues: { t: { value: 'hi' } },
          },
        },
      },
      'e',
    ],
    ['EmailSubmission/set', { accountId: A, create: { s: { identityId: me.id, emailId: '#d' } } }, 's'],
  ])
  const rcpts = h.queue.items.at(-1)?.req.rcpts.map((r) => [r.address.address, r.destination.class])
  assert.deepEqual(rcpts?.sort(), [
    ['bob@example.com', 'local'],
    ['dave@remote.example', 'remote'],
  ])
})
