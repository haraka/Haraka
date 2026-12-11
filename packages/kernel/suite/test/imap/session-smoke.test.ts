import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { startImap, type TestServer } from './support/fixtures.ts'

describe('imap session smoke', () => {
  let server: TestServer
  before(async () => {
    server = await startImap()
  })
  after(() => server.close())

  it('logs in, appends, selects, fetches, stores, expunges', async () => {
    const c = new RawImap(server.port)
    assert.match(await c.greeting, /^\* OK \[CAPABILITY IMAP4rev1/)
    const login = await c.run('LOGIN alice pw')
    assert.match(login.at(-1) as string, /OK \[CAPABILITY/)
    const app = await c.run(
      'APPEND INBOX (\\Seen) "01-Jan-2026 10:00:00 +0000"',
      'Subject: hi\r\nFrom: a@b.c\r\n\r\nhello\r\n',
    )
    assert.match(app.at(-1) as string, /OK \[APPENDUID \d+ 1\]/)
    const sel = await c.run('SELECT INBOX')
    assert.ok(sel.includes('* 1 EXISTS'), sel.join('\n'))
    const f = await c.run('FETCH 1 (UID FLAGS RFC822.SIZE ENVELOPE BODY[])')
    assert.match(f[0] as string, /^\* 1 FETCH \(UID 1 FLAGS \(\\Seen \\Recent\) RFC822\.SIZE 35 ENVELOPE/)
    const st = await c.run('STORE 1 +FLAGS (\\Deleted)')
    assert.match(st[0] as string, /FLAGS \(\\Seen \\Deleted \\Recent\)/)
    const ex = await c.run('EXPUNGE')
    assert.deepEqual(ex.slice(0, 1), ['* 1 EXPUNGE'])
    const lo = await c.run('LOGOUT')
    assert.match(lo[0] as string, /^\* BYE/)
    c.close()
  })
})
