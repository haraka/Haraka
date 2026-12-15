import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { it } from 'node:test'
import { createLogger } from 'haraka/core'
import { createDavHandler } from '#dav'
import { card, davConfig, davFixture, PROPFIND, USERS } from './support.ts'

it('publishes each authenticated request as a session and as a command with its status', async () => {
  const seen: { name: string; message: Record<string, unknown> }[] = []
  const names = ['haraka:session:start', 'haraka:session:end', 'haraka:command']
  const subs = names.map((name) => {
    const fn = (message: unknown) => void seen.push({ name, message: message as Record<string, unknown> })
    diagnostics_channel.subscribe(name, fn)
    return [name, fn] as const
  })
  const f = davFixture()
  try {
    assert.equal((await f.request('PROPFIND', '/dav/', { user: null, headers: { depth: '0' } })).status, 401)
    assert.equal((await f.request('OPTIONS', '/dav/')).status, 200)
    assert.equal(
      (await f.request('PROPFIND', '/dav/', { body: PROPFIND('d:displayname'), headers: { depth: '0' } })).status,
      207,
    )
    assert.equal(
      (await f.request('PUT', '/dav/addressbooks/acct-alice/default/x.vcf', { body: card('x', 'Ann') })).status,
      201,
    )
    assert.equal((await f.request('DELETE', '/dav/nowhere/')).status, 404)
  } finally {
    for (const [name, fn] of subs) diagnostics_channel.unsubscribe(name, fn)
  }
  const sessions = seen.filter((s) => s.name === 'haraka:session:start').map((s) => s.message)
  // OPTIONS answers before authentication, and the request without credentials never became a session
  assert.equal(sessions.length, 3)
  assert.ok(sessions.every((s) => s.protocol === 'dav' && /^dav-[0-9a-f]{12}$/.test(s.session as string)))
  const ends = seen.filter((s) => s.name === 'haraka:session:end').map((s) => s.message)
  assert.deepEqual(
    ends.map((e) => [e.protocol, sessions.some((s) => s.session === e.session), (e.durationMs as number) >= 0]),
    [
      ['dav', true, true],
      ['dav', true, true],
      ['dav', true, true],
    ],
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
      ['dav', 'PROPFIND', '207', null, true, true],
      ['dav', 'PUT', '201', null, true, true],
      ['dav', 'DELETE', '404', null, true, true],
    ],
  )
})

it('ends the session of a request that fails before it reaches a method', async () => {
  const ends: unknown[] = []
  const fn = (message: unknown) => void ends.push(message)
  diagnostics_channel.subscribe('haraka:session:end', fn)
  const handler = createDavHandler({
    sharing: () => {
      throw new Error('no groupware store')
    },
    authenticate: async () => ({ ok: true, principal: USERS.alice as never }),
    config: () => davConfig(),
    log: createLogger({ sinks: [] }, { scope: 'boot' }),
  })
  try {
    const res = await handler(
      new Request('http://dav.test/dav/calendars/acct-alice/', { method: 'PROPFIND', headers: { depth: '0' } }),
      undefined as never,
    )
    assert.equal(res.status, 500)
  } finally {
    diagnostics_channel.unsubscribe('haraka:session:end', fn)
  }
  assert.equal(ends.length, 1)
})
