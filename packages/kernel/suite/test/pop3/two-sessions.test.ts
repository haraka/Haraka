import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { assertLogIds } from '../../../../../tools/log-ids/index.ts'
import { ORIGIN, Pop3Client, startServer, type TestServer } from './support/server.ts'

const message = (n: number) => `Subject: m${n}\r\n\r\nbody ${n}\r\n`

describe('two sessions on one maildrop (RFC 1939 §6)', () => {
  let server: TestServer
  before(async () => {
    server = await startServer({ config: { main: { login_requires_tls: false } } })
  })
  after(() => server.close())

  const count = async () => {
    const { store, id } = await server.inbox('alice')
    return (await store.status(id)).messages
  }

  it('DELE in one session leaves the other its snapshot; only QUIT expunges, and only those UIDs', async () => {
    for (const n of [1, 2, 3]) await server.append('alice', message(n))
    const a = await Pop3Client.connect(server.port)
    const b = await Pop3Client.connect(server.port)
    await a.login()
    await b.login()
    assert.equal(await a.command('DELE 2'), '+OK Message 2 deleted\r\n')
    assert.equal(await b.command('STAT'), `+OK 3 ${3 * message(1).length}\r\n`)
    assert.equal(await b.command('RETR 2', true), `+OK ${message(2).length} octets\r\n${message(2)}.\r\n`)
    assert.equal(await count(), 3)

    // a message delivered after login is not in either snapshot
    await server.append('alice', message(4))
    assert.equal(await a.command('STAT'), `+OK 2 ${2 * message(1).length}\r\n`)

    assert.equal(await a.command('QUIT'), '+OK Signing off (2 messages left)\r\n')
    await a.closed
    assert.equal(await count(), 3)

    // b still numbers by its snapshot; message 2 is gone from the store now
    assert.equal(await b.command('STAT'), `+OK 3 ${3 * message(1).length}\r\n`)
    assert.equal(await b.command('RETR 2'), '-ERR Message 2 was removed by another session\r\n')
    assert.equal(await b.command('TOP 3 0', true), '+OK Top of message follows\r\nSubject: m3\r\n\r\n.\r\n')

    // deleting a message another session already expunged is harmless at UPDATE
    await b.command('DELE 2')
    await b.command('DELE 1')
    assert.equal(await b.command('QUIT'), '+OK Signing off (1 messages left)\r\n')
    await b.closed

    const { store, id } = await server.inbox('alice')
    const subjects: string[] = []
    for await (const page of store.fetchMeta(id, { ranges: [[1, 99]] }, ['envelope'], {}))
      for (const m of page) subjects.push(m.envelope?.subject ?? '')
    assert.deepEqual(subjects, ['m3', 'm4'])
    assertLogIds(server.capture)
  })

  it('a session that drops without QUIT changes nothing', async () => {
    const before = await count()
    const c = await Pop3Client.connect(server.port)
    await c.login()
    await c.command('DELE 1')
    await c.command('DELE 2')
    c.close()
    await c.closed
    await waitFor(
      () => server.rows().some((r) => r.msg === 'disconnected without QUIT; 2 deletions discarded'),
      'the session end',
    )
    assert.equal(await count(), before)
  })

  it('UIDL is stable across sessions', async () => {
    const one = await Pop3Client.connect(server.port)
    await one.login()
    const first = await one.command('UIDL', true)
    await one.command('QUIT')
    const two = await Pop3Client.connect(server.port)
    await two.login()
    assert.equal(await two.command('UIDL', true), first)
    await two.command('QUIT')
  })

  it('a \\Deleted flag set by IMAP is not expunged by a POP3 QUIT', async () => {
    const { store, id } = await server.inbox('alice')
    const uid = await server.append('alice', message(5))
    await store.store(id, { ranges: [[uid, uid]] }, { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
    const before = await count()
    const c = await Pop3Client.connect(server.port)
    await c.login()
    await c.command('DELE 1')
    await c.command('QUIT')
    assert.equal(await count(), before - 1)
    const left: number[] = []
    for await (const page of store.fetchMeta(id, { ranges: [[uid, uid]] }, ['flags'], {}))
      for (const m of page) left.push(m.uid)
    assert.deepEqual(left, [uid])
  })
})
