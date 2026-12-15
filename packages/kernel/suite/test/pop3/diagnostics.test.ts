import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { createPop3Shared } from '../../src/pop3/index.ts'
import { Pop3Client, startServer } from './support/server.ts'

it('publishes each session, each command with its status and time, and a connection the per-IP cap refused', async (t) => {
  const seen: { name: string; message: Record<string, unknown> }[] = []
  const names = ['haraka:session:start', 'haraka:session:end', 'haraka:command', 'haraka:listener:refused']
  const subs = names.map((name) => {
    const fn = (message: unknown) => void seen.push({ name, message: message as Record<string, unknown> })
    diagnostics_channel.subscribe(name, fn)
    return [name, fn] as const
  })
  const server = await startServer({
    shared: createPop3Shared(),
    config: { main: { login_requires_tls: false }, limits: { sessions_per_ip: 1 } },
  })
  t.after(async () => {
    for (const [name, fn] of subs) diagnostics_channel.unsubscribe(name, fn)
    await server.close()
  })
  const c = await Pop3Client.connect(server.port)
  assert.equal(await c.command('USER alice'), '+OK Send PASS\r\n')
  assert.match(await c.command('PASS secret'), /^\+OK/)
  assert.match(await c.command('STAT'), /^\+OK/)
  // the first session still holds the address's only slot
  const refused = await Pop3Client.connect(server.port)
  assert.match(refused.greeting, /Too many connections/)
  await refused.closed
  assert.match(await c.command('NOPE'), /^-ERR/)
  assert.match(await c.command('QUIT'), /^\+OK/)
  await c.closed
  await waitFor(() => seen.filter((s) => s.name === 'haraka:session:end').length === 2, 'both sessions to end')

  const sessions = seen.filter((s) => s.name === 'haraka:session:start').map((s) => s.message)
  assert.equal(sessions.length, 2)
  assert.ok(sessions.every((s) => s.protocol === 'pop3' && typeof s.session === 'string'))
  assert.ok(
    seen
      .filter((s) => s.name === 'haraka:session:end')
      .every((s) => s.message.protocol === 'pop3' && (s.message.durationMs as number) >= 0),
  )
  const own = seen.filter((s) => s.name === 'haraka:command' && s.message.session === sessions[0]?.session)
  assert.deepEqual(
    own.map((s) => {
      const m = s.message
      return [m.protocol, m.command, m.status, m.txn, (m.durationMs as number) >= 0]
    }),
    [
      ['pop3', 'USER', 'ok', null, true],
      ['pop3', 'PASS', 'ok', null, true],
      ['pop3', 'STAT', 'ok', null, true],
      // an unknown keyword is the client's own text: as a metric label it could grow without bound
      ['pop3', 'other', 'err', null, true],
      ['pop3', 'QUIT', 'ok', null, true],
    ],
  )
  assert.deepEqual(
    seen.filter((s) => s.name === 'haraka:listener:refused').map((s) => s.message),
    [{ protocol: 'pop3', reason: 'max_connections_per_ip' }],
  )
})
