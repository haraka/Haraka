import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { startImap } from './support/fixtures.ts'

describe('diagnostics: sessions, commands and refusals', () => {
  it('publishes each session, each command with its status and time, and a connection the per-IP cap refused', async () => {
    const seen: { name: string; message: Record<string, unknown> }[] = []
    const names = ['haraka:session:start', 'haraka:session:end', 'haraka:command', 'haraka:listener:refused']
    const subs = names.map((name) => {
      const fn = (message: unknown) => void seen.push({ name, message: message as Record<string, unknown> })
      diagnostics_channel.subscribe(name, fn)
      return [name, fn] as const
    })
    const server = await startImap({ settings: { sessionsPerIp: 1 } })
    try {
      const c = new RawImap(server.port)
      await c.greeting
      assert.match((await c.run('LOGIN alice pw')).at(-1) as string, / OK /)
      await c.run('CAPABILITY')
      assert.match((await c.run('SELECT nowhere')).at(-1) as string, / NO /)
      await c.run('LOGOUT')
      const refused = new RawImap(server.port)
      assert.match(await refused.greeting, /^\* BYE \[UNAVAILABLE\]/)
      await waitFor(() => seen.filter((s) => s.name === 'haraka:session:end').length === 2, 'both sessions to end')
    } finally {
      for (const [name, fn] of subs) diagnostics_channel.unsubscribe(name, fn)
      await server.close()
    }
    const sessions = seen.filter((s) => s.name === 'haraka:session:start').map((s) => s.message)
    assert.equal(sessions.length, 2)
    assert.ok(sessions.every((s) => s.protocol === 'imap' && typeof s.session === 'string'))
    const ends = seen.filter((s) => s.name === 'haraka:session:end').map((s) => s.message)
    assert.ok(ends.every((e) => e.protocol === 'imap' && (e.durationMs as number) >= 0))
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
            m.session === sessions[0]?.session,
            (m.durationMs as number) >= 0,
          ]
        }),
      [
        ['imap', 'LOGIN', 'OK', null, true, true],
        ['imap', 'CAPABILITY', 'OK', null, true, true],
        ['imap', 'SELECT', 'NO', null, true, true],
        ['imap', 'LOGOUT', 'OK', null, true, true],
      ],
    )
    assert.deepEqual(
      seen.filter((s) => s.name === 'haraka:listener:refused').map((s) => s.message),
      [{ protocol: 'imap', reason: 'max_connections_per_ip' }],
    )
  })
})
