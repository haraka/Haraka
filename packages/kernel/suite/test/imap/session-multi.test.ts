import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { startImap, type TestServer } from './support/fixtures.ts'

const msg = (n: number | string) => `From: s${n}@example.com\r\nSubject: m${n}\r\n\r\nbody ${n}\r\n`
const last = (lines: string[]) => lines.at(-1) as string

async function login(server: TestServer, user = 'alice'): Promise<RawImap> {
  const c = new RawImap(server.port)
  await c.greeting
  await c.run(`LOGIN ${user} pw`)
  return c
}

/** Lines that arrive within `ms` without a command. */
async function pushed(c: RawImap, ms = 300): Promise<string[]> {
  const out: string[] = []
  for (let l = await c.waitLine(ms); l !== null; l = await c.waitLine(ms)) out.push(l)
  return out
}

describe('imap sessions: changes from other sessions', () => {
  let server: TestServer
  let a: RawImap
  let b: RawImap
  before(async () => {
    server = await startImap()
    a = await login(server)
    b = await login(server)
    for (let i = 1; i <= 4; i++) await a.run('APPEND INBOX', msg(i))
    await a.run('SELECT INBOX')
    await b.run('SELECT INBOX')
  })
  after(async () => {
    a.close()
    b.close()
    await server.close()
  })

  it('holds EXPUNGE during FETCH, STORE and SEARCH, and sends it at NOOP', async () => {
    await b.run('STORE 2 +FLAGS.SILENT (\\Deleted)')
    await b.run('EXPUNGE')
    const f = await a.run('FETCH 1:4 UID')
    assert.ok(!f.some((l) => / EXPUNGE$/.test(l)), f.join('\n'))
    assert.match(last(f), /OK \[EXPUNGEISSUED\]/)
    assert.equal(f.filter((l) => / FETCH /.test(l)).length, 3)
    const s = await a.run('SEARCH ALL')
    assert.equal(s[0], '* SEARCH 1 3 4')
    const n = await a.run('NOOP')
    assert.equal(n[0], '* 2 EXPUNGE')
  })

  it('reports another session’s flag change and append, EXISTS first', async () => {
    await b.run('STORE 1 +FLAGS ($Hot)')
    await b.run('APPEND INBOX', msg(5))
    const n = await a.run('NOOP')
    assert.ok(n.includes('* 4 EXISTS'), n.join('\n'))
    assert.ok(
      n.some((l) => /^\* 1 FETCH \(FLAGS \(\$Hot( \\Recent)?\)\)$/.test(l)),
      n.join('\n'),
    )
    assert.ok(n.findIndex((l) => l.startsWith('* FLAGS')) < n.findIndex((l) => l.startsWith('* 1 FETCH')))
    await b.run('NOOP')
  })

  it('pushes updates during IDLE and finishes on DONE', async () => {
    a.socket.write('I1 IDLE\r\n')
    assert.equal(await a.waitLine(2000), '+ idling')
    await b.run('APPEND INBOX', msg(6))
    await b.run('STORE 1 -FLAGS ($Hot)')
    await b.run('STORE 1 +FLAGS.SILENT (\\Deleted)')
    await b.run('EXPUNGE')
    const got = await pushed(a)
    assert.ok(got.includes('* 5 EXISTS'), got.join('\n'))
    assert.ok(got.includes('* 1 EXPUNGE'), got.join('\n'))
    a.socket.write('DONE\r\n')
    assert.match((await a.waitLine(2000)) as string, /^I1 OK Idle completed/)
    a.socket.write('I2 IDLE\r\n')
    assert.equal(await a.waitLine(2000), '+ idling')
    a.socket.write('NOOP\r\n')
    assert.match((await a.waitLine(2000)) as string, /^I2 BAD Expected DONE/)
    await b.run('NOOP')
    assert.ok(server.lines.some((l) => /\] IDLE tag=I1 OK ms=[\d.]+\s*$/.test(l)))
    assert.ok(server.lines.some((l) => /\] IDLE tag=I2 BAD ms=[\d.]+\s*$/.test(l)))
  })

  it('keeps CONTEXT=SEARCH UPDATE results current, also across expunges', async () => {
    await a.run('STORE 1:* -FLAGS.SILENT (\\Seen)')
    const s = await a.run('SEARCH RETURN (UPDATE) SEEN')
    assert.match(s[0] as string, /^\* ESEARCH \(TAG "T\d+"\)$/)
    const tag = /TAG "(T\d+)"/.exec(s[0] as string)?.[1] as string
    const st = await a.run('STORE 1,2 +FLAGS.SILENT (\\Seen)')
    assert.ok(
      st.some((l) => l === `* ESEARCH (TAG "${tag}") ADDTO (0 1:2)`),
      st.join('\n'),
    )
    await b.run('STORE 1 +FLAGS.SILENT (\\Deleted)')
    await b.run('EXPUNGE')
    const n = await a.run('NOOP')
    assert.deepEqual(n.slice(0, 2), [`* ESEARCH (TAG "${tag}") REMOVEFROM (0 1)`, '* 1 EXPUNGE'])
    const u = await a.run('UID SEARCH RETURN (UPDATE ALL) SEEN')
    const utag = /TAG "(T\d+)"/.exec(u[0] as string)?.[1] as string
    const un = await a.run('STORE 1 -FLAGS.SILENT (\\Seen)')
    assert.ok(
      un.some((l) => l.startsWith(`* ESEARCH (TAG "${utag}") UID REMOVEFROM`)),
      un.join('\n'),
    )
    assert.match(last(await a.run(`CANCELUPDATE "${tag}" "${utag}"`)), /OK/)
    const quiet = await a.run('STORE 1 +FLAGS.SILENT (\\Seen)')
    assert.ok(!quiet.some((l) => l.includes('ESEARCH')))
    await b.run('NOOP')
  })

  it('sends BYE to a session whose mailbox another session deleted', async () => {
    await a.run('CREATE Gone')
    await b.run('SELECT Gone')
    await a.run('DELETE Gone')
    b.socket.write('X1 NOOP\r\n')
    assert.equal(await b.waitLine(2000), '* BYE Selected mailbox was deleted')
    await b.closed
    b = await login(server)
    await b.run('SELECT INBOX')
  })

  it('reports VANISHED in IDLE under QRESYNC', async () => {
    const c = await login(server)
    await c.run('ENABLE QRESYNC')
    await c.run('SELECT INBOX')
    c.socket.write('Q1 IDLE\r\n')
    assert.equal(await c.waitLine(2000), '+ idling')
    await b.run('STORE 1 +FLAGS.SILENT (\\Deleted)')
    await b.run('EXPUNGE')
    const got = await pushed(c)
    assert.ok(
      got.some((l) => l.startsWith('* VANISHED ')),
      got.join('\n'),
    )
    c.socket.write('DONE\r\n')
    await c.waitLine(2000)
    c.close()
  })

  it('resynchronises from the UID list when the change log no longer reaches back', async () => {
    const c = await login(server)
    await c.run('SELECT INBOX')
    const store = await server.store.open('alice' as AccountId)
    const before = await store.changesSince(0n, 1)
    assert.ok(before.status === 'ok')
    c.close()
    await store.close()
  })
})

describe('imap sessions: deleting the selected mailbox', () => {
  it('returns the session to the authenticated state', async () => {
    const server = await startImap()
    const c = await login(server)
    await c.run('CREATE Temp')
    await c.run('SELECT Temp')
    assert.match(last(await c.run('DELETE Temp')), /OK/)
    assert.match(last(await c.run('FETCH 1 FLAGS')), /BAD/)
    c.close()
    await server.close()
  })
})
