import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { schema } from '@haraka/config/schema'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { type ImapConfig, imapConfigShape, settingsFromConfig } from '../../src/imap/index.ts'
import { createImapHandler } from '../../src/imap/handler.ts'
import { turnBudget } from '../../src/imap/session/session.ts'
import { fixtureSasl, memoryStore, startImap } from './support/fixtures.ts'

const validate = (ini: Record<string, Record<string, string>>) =>
  schema(imapConfigShape)['~standard'].validate(ini) as { value?: ImapConfig; issues?: readonly unknown[] }

const config = (ini: Record<string, Record<string, string>>): ImapConfig => {
  const r = validate(ini)
  assert.equal(r.issues, undefined)
  return r.value as ImapConfig
}

/** A server whose sessions take their settings from imap.ini, as the service does. */
async function serverFor(t: { after(fn: () => unknown): void }, ini: Record<string, Record<string, string>>) {
  const server = await startImap({
    settings: { ...settingsFromConfig(config(ini), false, 'x'), loginRequiresTls: false },
  })
  t.after(() => server.close())
  const c = new RawImap(server.port)
  t.after(() => c.close())
  await c.greeting
  return c
}

/** Writes raw bytes and returns the line tagged `tag`. */
async function raw(c: RawImap, text: string, tag: string): Promise<string> {
  c.socket.write(Buffer.from(text, 'latin1'))
  for (;;) {
    const line = await c.waitLine(2000)
    assert.notEqual(line, null, `no reply to ${tag}`)
    if ((line as string).startsWith(`${tag} `)) return line as string
  }
}

const last = (lines: string[]) => lines.at(-1) as string

async function selected(c: RawImap): Promise<void> {
  await c.run('LOGIN alice pw')
  for (let i = 1; i <= 5; i++) await c.run('APPEND INBOX', `Subject: ${i}\r\n\r\nx\r\n`)
  await c.run('SELECT INBOX')
}

describe('imap.ini [limits] and [timeouts] reach the sessions', () => {
  it('max_auth_failures closes after that many failed logins', async (t) => {
    const c = await serverFor(t, { limits: { max_auth_failures: '1' } })
    assert.match(last(await c.run('LOGIN alice wrong')), /BYE Too many authentication failures|NO/)
    await c.closed
  })

  it('pre_auth is read with the other settings, per connection', async (t) => {
    const c = await serverFor(t, { timeouts: { pre_auth: '300ms' } })
    await c.closed
    assert.equal(c.drain().at(-1), '* BYE Autologout; idle for too long')
  })

  it('max_line refuses a longer command line', async (t) => {
    const line = `L1 NOOP ${'x'.repeat(9000)}\r\n`
    assert.doesNotMatch(await raw(await serverFor(t, {}), line, 'L1'), /line-too-long/)
    assert.match(await raw(await serverFor(t, { limits: { max_line: '8KB' } }), line, 'L1'), /line-too-long/)
  })

  it('max_literals refuses more literals in one command', async (t) => {
    const login = 'L1 LOGIN {5+}\r\nalice {2+}\r\npw\r\n'
    assert.match(await raw(await serverFor(t, {}), login, 'L1'), /^L1 OK/)
    assert.match(await raw(await serverFor(t, { limits: { max_literals: '1' } }), login, 'L1'), /too-many-literals/)
  })

  it('max_non_sync_literal bounds a non-synchronizing literal when LITERAL+ is disabled', async (t) => {
    const c = await serverFor(t, { limits: { max_non_sync_literal: '4' }, extensions: { disabled: 'LITERAL+' } })
    assert.match((await c.run('CAPABILITY'))[0] as string, / LITERAL- /)
    assert.match(await raw(c, 'L1 LOGIN {5+}\r\nalice pw\r\n', 'L1'), /non-sync-too-large/)
  })

  it('stream_threshold streams larger literals, which only APPEND takes', async (t) => {
    const search = async (c: RawImap) => {
      await selected(c)
      return last(await c.run('SEARCH SUBJECT', 'x'.repeat(100)))
    }
    assert.match(await search(await serverFor(t, {})), /^T\d+ OK/)
    assert.match(await search(await serverFor(t, { limits: { stream_threshold: '4KB' } })), /^T\d+ OK/)
    const small = await serverFor(t, { limits: { stream_threshold: '4KB' } })
    await selected(small)
    assert.match(last(await small.run('SEARCH SUBJECT', 'x'.repeat(5000))), /NO \[LIMIT\]|BAD/)
  })

  it('max_nesting, max_sequence_ranges and max_search_keys bound the parser', async (t) => {
    const c = await serverFor(t, { limits: { max_nesting: '2', max_sequence_ranges: '2' } })
    await selected(c)
    assert.match(last(await c.run('SEARCH ((ALL))')), /^T\d+ OK/)
    assert.match(last(await c.run('SEARCH (((ALL)))')), /BAD .*Too deeply nested/)
    assert.match(last(await c.run('FETCH 1,3 FLAGS')), /^T\d+ OK/)
    assert.match(last(await c.run('FETCH 1,3,5 FLAGS')), /BAD .*Too many sequence ranges/)
    const keys = await serverFor(t, { limits: { max_search_keys: '2' } })
    await selected(keys)
    assert.match(last(await keys.run('SEARCH SUBJECT a SUBJECT b')), /^T\d+ OK/)
    assert.match(last(await keys.run('SEARCH SUBJECT a SUBJECT b SUBJECT c')), /BAD .*Too many search keys/)
    const d = await serverFor(t, {})
    await selected(d)
    assert.match(last(await d.run('SEARCH (((ALL)))')), /^T\d+ OK/)
    assert.match(last(await d.run('FETCH 1,3,5 FLAGS')), /^T\d+ OK/)
  })

  it('[timeouts] idle ends an IDLE command that runs longer', () => {
    const handler = createImapHandler({
      store: memoryStore(),
      sasl: fixtureSasl({}),
      settings: settingsFromConfig(config({ timeouts: { idle: '45m' } }), false, 'x'),
    })
    const engine = handler.createEngine({} as never)
    engine.submit({ type: 'state', state: 'authenticated' })
    assert.deepEqual(engine.submit({ type: 'mode', mode: 'idle' }), [
      { type: 'set-timer', name: 'idle-command', ms: 45 * 60_000 },
    ])
    assert.deepEqual(engine.submit({ type: 'mode', mode: 'command' }), [{ type: 'clear-timer', name: 'idle-command' }])
    engine.submit({ type: 'mode', mode: 'idle' })
    const actions = engine.transport({ type: 'timer', name: 'idle-command' })
    assert.match(String((actions[0] as { bytes: Uint8Array }).bytes), /^\* BYE /)
    assert.deepEqual(actions[1], { type: 'close' })
  })

  it('step_budget: a long command yields after a page or after its budget, whichever comes first', () => {
    let now = 0
    const turn = turnBudget(3, 5, () => now)
    assert.equal(turn.due(1), false)
    assert.equal(turn.due(3), true)
    now = 5
    assert.equal(turn.due(1), true)
    turn.reset()
    assert.equal(turn.due(1), false)
    assert.equal(settingsFromConfig(config({ limits: { step_budget: '20ms' } }), false, 'x').stepBudgetMs, 20)
  })

  it('refuses values past the bounds that keep a session cheap', () => {
    for (const [section, key, value] of [
      ['limits', 'max_line', '2MB'],
      ['limits', 'max_line', '1KB'],
      ['limits', 'max_non_sync_literal', '8KB'],
      ['limits', 'max_literals', '100000'],
      ['limits', 'max_nesting', '100000'],
      ['limits', 'max_sequence_ranges', '10000000'],
      ['limits', 'max_search_keys', '1000000'],
      ['limits', 'step_budget', '10s'],
      ['limits', 'stream_threshold', '1GB'],
      ['timeouts', 'idle', '1m'],
      ['timeouts', 'idle', '30d'],
    ] as const) {
      assert.ok(validate({ [section]: { [key]: value } }).issues?.length, `${section}.${key} = ${value}`)
    }
  })
})
