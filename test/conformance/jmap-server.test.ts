import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { after, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { closeOnSignal, type JmapTestServer, main, startJmapTestServer } from '../../conformance/jmap/server.ts'
import { Sink } from '../support/tmp.ts'

const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission']
const servers: JmapTestServer[] = []
after(async () => {
  for (const s of servers) await s.close()
})
const start = async () => {
  const s = await startJmapTestServer({ accounts: ['alice@jmap.test'] })
  servers.push(s)
  return s
}
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`

describe('JMAP-TestSuite server', () => {
  it('authenticates every account by Basic and Bearer', async () => {
    const s = await start()
    const [alice] = s.accounts
    assert.ok(alice)
    const session = (authorization?: string) =>
      fetch(`http://127.0.0.1:${s.port}/.well-known/jmap`, authorization ? { headers: { authorization } } : {})
    const res = await session(basic(alice.username, alice.password))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { username: string; primaryAccounts: Record<string, string> }
    assert.equal(body.username, 'alice@jmap.test')
    assert.equal(body.primaryAccounts['urn:ietf:params:jmap:mail'], alice.accountId)
    assert.equal((await session(`Bearer ${alice.token}`)).status, 200)
    for (const bad of [
      basic(alice.username, 'wrong'),
      basic('nobody', 'x'),
      'Basic bm9jb2xvbg==',
      'Digest x',
      undefined,
    ])
      assert.equal((await session(bad)).status, 401, bad)
  })

  it('creates a fresh account per admin request', async () => {
    const s = await start()
    const admin = (init: RequestInit) => fetch(`http://127.0.0.1:${s.adminPort}/accounts`, init)
    const made = await admin({ method: 'POST' })
    assert.equal(made.status, 201)
    const account = (await made.json()) as { username: string; accountId: string }
    assert.deepEqual([account.username, account.accountId], ['jt-2@jmap.test', 'a2'])
    const named = await admin({ method: 'POST', body: JSON.stringify({ username: 'bob@jmap.test' }) })
    assert.equal(((await named.json()) as { username: string }).username, 'bob@jmap.test')
    const again = await admin({ method: 'POST', body: JSON.stringify({ username: 'bob@jmap.test' }) })
    assert.deepEqual([again.status, await again.json()], [400, { error: 'account bob@jmap.test exists' }])
    assert.equal((await admin({ method: 'POST', body: '{' })).status, 400)
    assert.equal((await admin({ method: 'GET' })).status, 404)
    assert.equal(s.accounts.length, 3)
  })

  it('queues what EmailSubmission sends', async () => {
    const s = await start()
    const alice = s.provision('carol@jmap.test')
    const call = async (methodCalls: unknown[]) => {
      const res = await fetch(`http://127.0.0.1:${s.port}/jmap/api`, {
        method: 'POST',
        headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ using: USING, methodCalls }),
      })
      return ((await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }).methodResponses
    }
    const accountId = alice.accountId
    const [boxes, identities] = (
      await call([
        ['Mailbox/get', { accountId }, 'm'],
        ['Identity/get', { accountId }, 'i'],
      ])
    ).map((r) => r[1])
    const drafts = ((boxes?.list ?? []) as { id: string; role: string }[]).find((b) => b.role === 'drafts')
      ?.id as string
    const identityId = ((identities?.list ?? []) as { id: string }[])[0]?.id
    const responses = await call([
      [
        'Email/set',
        {
          accountId,
          create: {
            e: {
              mailboxIds: { [drafts]: true },
              from: [{ email: alice.username }],
              to: [{ email: 'dave@example.org' }],
              subject: 'hi',
              bodyValues: { b: { value: 'hello' } },
              textBody: [{ partId: 'b', type: 'text/plain' }],
            },
          },
        },
        's',
      ],
      ['EmailSubmission/set', { accountId, create: { x: { identityId, emailId: '#e' } } }, 'x'],
    ])
    assert.ok(responses[1]?.[1].created, JSON.stringify(responses))
    assert.equal(s.queued, 1)
  })

  it('prints its endpoints when started from the command line, and stops on a signal', async () => {
    const out = new Sink()
    const s = await main(['--account', 'eve@jmap.test', '--log-level', 'info'], out)
    const ready = JSON.parse(out.text) as { ready: boolean; port: number; adminPort: number; accounts: unknown[] }
    assert.deepEqual([ready.ready, ready.port, ready.adminPort, ready.accounts.length], [true, s.port, s.adminPort, 1])
    const proc = new EventEmitter()
    closeOnSignal(s, proc)
    proc.emit('SIGTERM')
    await waitFor(
      () =>
        fetch(`http://127.0.0.1:${s.port}/jmap/session`).then(
          async (res) => {
            await res.body?.cancel()
            return false
          },
          () => true,
        ),
      'the server to stop listening',
    )
  })

  it('fails to start on a port in use', async () => {
    const s = await start()
    await assert.rejects(startJmapTestServer({ port: s.port }), { code: 'EADDRINUSE' })
  })
})
