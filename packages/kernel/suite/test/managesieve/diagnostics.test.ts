import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { Client, plain, startServer } from './support.ts'

it('publishes each session, and each command with its status and time', async (t) => {
  const seen: { name: string; message: Record<string, unknown> }[] = []
  const names = ['haraka:session:start', 'haraka:session:end', 'haraka:command']
  const subs = names.map((name) => {
    const fn = (message: unknown) => void seen.push({ name, message: message as Record<string, unknown> })
    diagnostics_channel.subscribe(name, fn)
    return [name, fn] as const
  })
  const s = await startServer()
  t.after(async () => {
    for (const [name, fn] of subs) diagnostics_channel.unsubscribe(name, fn)
    await s.close()
  })
  const c = await Client.connect(s.port)
  assert.match(await c.command(`AUTHENTICATE "PLAIN" "${plain('alice', 'secret')}"`), /^OK "Authenticated"\r\n$/)
  assert.match(await c.command('NOOP'), /^OK/)
  assert.match(await c.command('X-ANYTHING-GOES'), /^NO "Unknown command"/)
  c.end()
  await waitFor(() => seen.filter((x) => x.name === 'haraka:session:end').length === 1, 'the session to end')

  assert.deepEqual(
    seen.filter((x) => x.name === 'haraka:session:start').map((x) => x.message),
    [{ session: 'MS1', protocol: 'managesieve' }],
  )
  const end = seen.find((x) => x.name === 'haraka:session:end')?.message
  assert.equal(end?.protocol, 'managesieve')
  assert.equal(end?.session, 'MS1')
  assert.ok((end?.durationMs as number) >= 0)
  assert.deepEqual(
    seen
      .filter((x) => x.name === 'haraka:command')
      .map((x) => {
        const m = x.message
        return [m.protocol, m.command, m.status, m.txn, m.session, (m.durationMs as number) >= 0]
      }),
    [
      ['managesieve', 'AUTHENTICATE', 'ok', null, 'MS1', true],
      ['managesieve', 'NOOP', 'ok', null, 'MS1', true],
      // an unknown command is the client's own text: as a metric label it could grow without bound
      ['managesieve', 'other', 'no', null, 'MS1', true],
    ],
  )
})
