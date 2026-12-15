import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { after, before, it } from 'node:test'
import { type Harness, harness } from './support.ts'

let h: Harness
before(async () => {
  h = await harness()
})
after(() => h.close())

it('publishes each authenticated request as a session and each method call as a command', async () => {
  const seen: { name: string; message: Record<string, unknown> }[] = []
  const names = ['haraka:session:start', 'haraka:session:end', 'haraka:command']
  const subs = names.map((name) => {
    const fn = (message: unknown) => void seen.push({ name, message: message as Record<string, unknown> })
    diagnostics_channel.subscribe(name, fn)
    return [name, fn] as const
  })
  try {
    assert.equal((await h.fetch('/jmap/session', { token: 'wrong' })).status, 401)
    assert.equal((await h.fetch('/jmap/session')).status, 200)
    const responses = await h.call([
      ['Mailbox/get', { accountId: 'acc-alice', ids: null }, 'c1'],
      ['Unknown/Method', {}, 'c2'],
    ])
    assert.equal(responses.length, 2)
    assert.equal(responses[1]?.[0], 'error')
    // an unknown method outside the declared capabilities fails the request before any call runs
    const bad = await h.fetch('/jmap/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ using: ['urn:example:nope'], methodCalls: [] }),
    })
    assert.equal(bad.status, 400)
  } finally {
    for (const [name, fn] of subs) diagnostics_channel.unsubscribe(name, fn)
  }
  const sessions = seen.filter((s) => s.name === 'haraka:session:start').map((s) => s.message)
  // the 401 is no session; the 400 is (the request authenticated)
  assert.equal(sessions.length, 3)
  assert.ok(sessions.every((s) => s.protocol === 'jmap' && /^jmap-[0-9a-f]{12}$/.test(s.session as string)))
  assert.equal(seen.filter((s) => s.name === 'haraka:session:end').length, 3)
  assert.ok(
    seen
      .filter((s) => s.name === 'haraka:session:end')
      .every((s) => s.message.protocol === 'jmap' && (s.message.durationMs as number) >= 0),
  )
  assert.deepEqual(
    seen
      .filter((s) => s.name === 'haraka:command')
      .map((s) => {
        const m = s.message
        return [
          m.protocol,
          m.command,
          m.status,
          m.txn,
          sessions.some((x) => x.session === m.session),
          (m.durationMs as number) >= 0,
        ]
      }),
    [
      ['jmap', 'Mailbox/get', 'ok', null, true, true],
      // an unknown method name is the client's own text: as a metric label it could grow without bound
      ['jmap', 'other', 'error', null, true, true],
    ],
  )
})
