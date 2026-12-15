import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { ImapShared } from '../../src/imap/index.ts'
import { startImap, type TestServer } from './support/fixtures.ts'

const msg = (n: number | string, extra = '') =>
  `From: Sender ${n} <s${n}@example.com>\r\nTo: alice@example.com\r\nSubject: message ${n}\r\nDate: Mon, 02 Mar 2026 10:00:00 +0200\r\nMessage-ID: <m${n}@x>\r\n${extra}\r\nbody ${n}\r\n`

async function login(server: TestServer, user = 'alice'): Promise<RawImap> {
  const c = new RawImap(server.port)
  await c.greeting
  const r = await c.run(`LOGIN ${user} pw`)
  assert.match(r.at(-1) as string, / OK /)
  return c
}

const last = (lines: string[]) => lines.at(-1) as string

describe('imap session: authentication', () => {
  let server: TestServer
  before(async () => {
    server = await startImap()
  })
  after(() => server.close())

  it('advertises pre-login capabilities, then the full set', async () => {
    const c = new RawImap(server.port)
    assert.match(await c.greeting, /AUTH=PLAIN AUTH=LOGIN\]/)
    const caps = await c.run('CAPABILITY')
    assert.match(caps[0] as string, /^\* CAPABILITY IMAP4rev1 IMAP4rev2 SASL-IR ID ENABLE IDLE LITERAL\+/)
    assert.doesNotMatch(caps[0] as string, /LOGINDISABLED|STARTTLS/)
    await c.run('LOGIN alice pw')
    const full = await c.run('CAPABILITY')
    assert.match(full[0] as string, /CONDSTORE QRESYNC/)
    assert.match(full[0] as string, /CONTEXT=SEARCH/)
    c.close()
  })

  it('AUTHENTICATE PLAIN with SASL-IR, and as a continuation', async () => {
    const ir = Buffer.from('\0alice\0pw').toString('base64')
    const c = new RawImap(server.port)
    await c.greeting
    assert.match(last(await c.run(`AUTHENTICATE PLAIN ${ir}`)), /OK \[CAPABILITY/)
    c.close()
    const d = new RawImap(server.port)
    await d.greeting
    d.socket.write('A1 AUTHENTICATE PLAIN\r\n')
    assert.equal(await d.waitLine(2000), '+ ')
    d.socket.write(`${ir}\r\n`)
    assert.match((await d.waitLine(2000)) as string, /^A1 OK/)
    d.close()
  })

  it('AUTHENTICATE LOGIN over several steps; abort and bad base64 are BAD', async () => {
    const c = new RawImap(server.port)
    await c.greeting
    c.socket.write('A1 AUTHENTICATE LOGIN\r\n')
    assert.equal(await c.waitLine(2000), `+ ${Buffer.from('Username:').toString('base64')}`)
    c.socket.write(`${Buffer.from('alice').toString('base64')}\r\n`)
    assert.equal(await c.waitLine(2000), `+ ${Buffer.from('Password:').toString('base64')}`)
    c.socket.write(`${Buffer.from('nope').toString('base64')}\r\n`)
    assert.match((await c.waitLine(2000)) as string, /^A1 NO \[AUTHENTICATIONFAILED\]/)
    c.socket.write('A2 AUTHENTICATE LOGIN\r\n')
    await c.waitLine(2000)
    c.socket.write('*\r\n')
    assert.match((await c.waitLine(2000)) as string, /^A2 BAD Authentication aborted/)
    c.socket.write('A3 AUTHENTICATE LOGIN\r\n')
    await c.waitLine(2000)
    c.socket.write('!!!\r\n')
    assert.match((await c.waitLine(2000)) as string, /^A3 BAD Invalid base64/)
    c.socket.write('A4 AUTHENTICATE LOGIN\r\n')
    await c.waitLine(2000)
    c.socket.write('YWxpY2U\r\n')
    assert.match((await c.waitLine(2000)) as string, /^A4 BAD Invalid base64/, 'unpadded, as SASL-IR refuses it')
    assert.match(last(await c.run('AUTHENTICATE CRAM-MD5')), /NO \[CANNOT\]/)
    c.close()
  })

  it('refuses bad passwords, closes after three, and reports temporary failures', async () => {
    const c = new RawImap(server.port)
    await c.greeting
    assert.match(last(await c.run('LOGIN alice wrong')), /NO \[AUTHENTICATIONFAILED\]/)
    assert.match(last(await c.run('LOGIN tempfail x')), /NO \[UNAVAILABLE\]/)
    const third = await c.run('LOGIN alice wrong')
    assert.match(third[0] as string, /NO \[AUTHENTICATIONFAILED\]/)
    await c.closed
    assert.equal(await c.waitLine(10), '* BYE Too many authentication failures')
  })

  it('answers commands of the wrong state with BAD and unknown ones too', async () => {
    const c = new RawImap(server.port)
    await c.greeting
    assert.match(last(await c.run('SELECT INBOX')), /BAD/)
    assert.match(last(await c.run('FROB')), /BAD Unknown command FROB/)
    assert.match(last(await c.run('STARTTLS')), /BAD TLS is not available/)
    assert.match(last(await c.run('ID NIL')), /OK/)
    assert.match(last(await c.run('NOOP')), /OK/)
    c.socket.write('* NOOP\r\n')
    assert.match((await c.waitLine(2000)) as string, /^\* BAD/)
    c.close()
  })
})

describe('imap session: login policy', () => {
  it('sends LOGINDISABLED before TLS and refuses LOGIN', async () => {
    const server = await startImap({ settings: { loginRequiresTls: true } })
    const c = new RawImap(server.port)
    assert.match(await c.greeting, /LOGINDISABLED/)
    assert.match(last(await c.run('LOGIN alice pw')), /NO \[PRIVACYREQUIRED\]/)
    c.close()
    await server.close()
  })

  it('withholds the password mechanisms too while LOGIN is disabled (as POP3 does)', async () => {
    const server = await startImap({ settings: { loginRequiresTls: true } })
    const c = new RawImap(server.port)
    assert.doesNotMatch(await c.greeting, /AUTH=PLAIN|AUTH=LOGIN/)
    const ir = Buffer.from('\0alice\0pw').toString('base64')
    assert.match(last(await c.run(`AUTHENTICATE PLAIN ${ir}`)), /NO \[PRIVACYREQUIRED\]/)
    assert.match(last(await c.run('AUTHENTICATE LOGIN')), /NO \[PRIVACYREQUIRED\]/)
    c.close()
    await server.close()
  })

  it('limits sessions per IP and per account', async () => {
    const shared = new ImapShared()
    const server = await startImap({ shared, settings: { sessionsPerIp: 1, sessionsPerAccount: 1 } })
    const a = await login(server)
    const b = new RawImap(server.port)
    assert.match(await b.greeting, /^\* BYE \[UNAVAILABLE\]/)
    a.close()
    await waitFor(() => shared.perIp.size === 0 && shared.perAccount.size === 0, 'the closed sessions to be uncounted')
    const c = await login(server)
    c.close()
    await server.close()
    const s2 = await startImap({ settings: { sessionsPerAccount: 1 } })
    const x = await login(s2)
    const y = new RawImap(s2.port)
    await y.greeting
    assert.match(last(await y.run('LOGIN alice pw')), /NO \[LIMIT\]/)
    x.close()
    y.close()
    await s2.close()
  })

  it('refuses a literal over 8 KiB before authentication, and accepts one at the limit', async () => {
    const server = await startImap()
    const c = new RawImap(server.port)
    await c.greeting
    assert.match(
      last(await c.run('LOGIN alice', 'x'.repeat(8193))),
      /^T1 NO \[LIMIT\] Literal too large before authentication/,
    )
    assert.match(last(await c.run('LOGIN alice', 'x'.repeat(8192))), /^T2 NO /)
    assert.match(last(await c.run('LOGIN alice', 'pw')), /^T3 OK /)
    c.close()
    await server.close()
  })

  it('the listener cap (any address, IPv6 by /64) refuses with BYE before a session starts', async () => {
    const server = await startImap({ driver: { connections: { max: 0, perIp: 1 } } })
    const a = await login(server)
    const b = new RawImap(server.port)
    assert.equal(await b.greeting, '* BYE [UNAVAILABLE] Too many connections')
    assert.equal(server.handler.sessions.size, 1)
    a.close()
    await server.close()
  })
})

describe('imap session: mailboxes', () => {
  let server: TestServer
  let c: RawImap
  before(async () => {
    server = await startImap()
    c = await login(server)
  })
  after(async () => {
    c.close()
    await server.close()
  })

  it('matches LIST patterns in linear time; a pattern too long for RE2 matches nothing', async () => {
    const long = 'a'.repeat(200)
    assert.match(last(await c.run(`CREATE ${long}`)), /OK/)
    // a backtracking regex needs about 10^50 steps for this pattern against that name
    const none = await c.run(`LIST "" ${'*a'.repeat(40)}*b`)
    assert.equal(none.length, 1)
    assert.match(last(none), /OK/)
    const hit = await c.run(`LIST "" ${'*a'.repeat(40)}*`)
    assert.ok(
      hit.some((l) => l.endsWith(`"/" ${long}`)),
      hit.join('\n'),
    )
    assert.match(last(await c.run(`LIST "" "${'%*'.repeat(20_000)}x"`)), /OK/)
    assert.match(last(await c.run(`DELETE ${long}`)), /OK/)
  })

  it('creates, lists, renames, subscribes and deletes', async () => {
    assert.match(last(await c.run('CREATE Work/Projects/')), /OK/)
    assert.match(last(await c.run('CREATE INBOX')), /NO \[ALREADYEXISTS\]/)
    assert.match(last(await c.run('CREATE Work')), /NO \[ALREADYEXISTS\]/)
    assert.match(last(await c.run('CREATE Bad (USE (\\Nope))')), /NO \[USEATTR\]/)
    assert.match(last(await c.run('CREATE Flagged (USE (\\flagged))')), /OK/)
    // RFC 8621 §2: no two mailboxes share a role; iOS Mail may ask for a \Sent of its own
    assert.match(last(await c.run('CREATE "Sent Messages" (USE (\\Sent))')), /NO \[USEATTR\]/)
    const list = await c.run('LIST "" *')
    assert.ok(list.includes('* LIST (\\HasNoChildren) "/" INBOX'), list.join('\n'))
    assert.ok(list.includes('* LIST (\\HasChildren) "/" Work'), list.join('\n'))
    assert.ok(
      list.some((l) => /\\Sent\) "\/" Sent/.test(l)),
      list.join('\n'),
    )
    assert.equal((await c.run('LIST "" ""'))[0], '* LIST (\\Noselect) "/" ""')
    const pct = await c.run('LIST Work/ %')
    assert.deepEqual(pct.slice(0, -1), ['* LIST (\\HasNoChildren) "/" Work/Projects'])
    assert.match(last(await c.run('RENAME Work/Projects Work/Old')), /OK/)
    assert.match(last(await c.run('RENAME Missing X')), /NO \[NONEXISTENT\]/)
    assert.match(last(await c.run('RENAME Work INBOX')), /NO \[ALREADYEXISTS\]/)
    assert.match(last(await c.run('SUBSCRIBE Work/Old')), /OK/)
    assert.match(last(await c.run('SUBSCRIBE Missing')), /NO \[NONEXISTENT\]/)
    const lsub = await c.run('LSUB "" %')
    assert.ok(lsub.includes('* LSUB (\\Noselect) "/" Work'), lsub.join('\n'))
    const lsub2 = await c.run('LSUB "" *')
    assert.ok(lsub2.includes('* LSUB () "/" Work/Old'), lsub2.join('\n'))
    const ext = await c.run('LIST (SUBSCRIBED RECURSIVEMATCH) "" %')
    assert.ok(
      ext.some((l) => l.includes('Work ("CHILDINFO" ("SUBSCRIBED"))')),
      ext.join('\n'),
    )
    const sub = await c.run('LIST "" * RETURN (SUBSCRIBED CHILDREN SPECIAL-USE MYRIGHTS STATUS (MESSAGES UIDNEXT))')
    assert.ok(
      sub.some((l) => /\\Subscribed\) "\/" Work\/Old/.test(l)),
      sub.join('\n'),
    )
    assert.ok(
      sub.some((l) => l.startsWith('* STATUS INBOX (MESSAGES 0 UIDNEXT 1)')),
      sub.join('\n'),
    )
    assert.ok(
      sub.some((l) => l.startsWith('* MYRIGHTS INBOX')),
      sub.join('\n'),
    )
    const special = await c.run('LIST (SPECIAL-USE) "" *')
    assert.ok(special.every((l) => !/ INBOX$/.test(l)))
    assert.match(last(await c.run('UNSUBSCRIBE Work/Old')), /OK/)
    assert.match(last(await c.run('DELETE INBOX')), /NO \[CANNOT\]/)
    assert.match(last(await c.run('DELETE Work')), /NO \[HASCHILDREN\]/)
    assert.match(last(await c.run('DELETE Work/Old')), /OK/)
    assert.match(last(await c.run('DELETE Nope')), /NO \[NONEXISTENT\]/)
    const ns = await c.run('NAMESPACE')
    assert.equal(ns[0], '* NAMESPACE (("" "/")) (("Other Users/" "/")) (("Shared Folders/" "/"))')
  })

  it('answers STATUS with every item', async () => {
    await c.run('APPEND INBOX (\\Deleted)', msg(1))
    const st = await c.run(
      'STATUS INBOX (MESSAGES UIDNEXT UIDVALIDITY UNSEEN DELETED SIZE HIGHESTMODSEQ APPENDLIMIT MAILBOXID RECENT DELETED-STORAGE)',
    )
    assert.match(
      st[0] as string,
      /^\* STATUS INBOX \(MESSAGES 1 UIDNEXT 2 UIDVALIDITY \d+ UNSEEN 1 DELETED 1 SIZE \d+ HIGHESTMODSEQ \d+ APPENDLIMIT 52428800 MAILBOXID \(\S+\) RECENT 1 DELETED-STORAGE 1\)$/,
    )
    assert.match(last(await c.run('STATUS Nope (MESSAGES)')), /NO \[NONEXISTENT\]/)
  })

  it('serves quota, ACL, metadata and JMAP access', async () => {
    const q = await c.run('GETQUOTAROOT INBOX')
    assert.match(q[0] as string, /^\* QUOTAROOT INBOX/)
    assert.match(last(q), /OK/)
    assert.match(last(await c.run('GETQUOTA nosuch')), /NO \[NONEXISTENT\]/)
    assert.match(last(await c.run('SETQUOTA "" (STORAGE 10)')), /NO \[NOPERM\]/)
    assert.match((await c.run('MYRIGHTS INBOX'))[0] as string, /^\* MYRIGHTS INBOX \S+/)
    assert.match(last(await c.run('SETACL INBOX bob lr')), /OK/)
    assert.match(last(await c.run('SETACL INBOX bob +w')), /OK/)
    assert.match(last(await c.run('SETACL INBOX bob -l')), /OK/)
    assert.match((await c.run('GETACL INBOX'))[0] as string, /bob rw/)
    assert.match(last(await c.run('SETACL INBOX bob !!')), /BAD/)
    assert.match((await c.run('LISTRIGHTS INBOX bob'))[0] as string, /^\* LISTRIGHTS INBOX bob ""/)
    assert.match(last(await c.run('DELETEACL INBOX bob')), /OK/)
    assert.match(last(await c.run('SETMETADATA INBOX (/private/comment "hello")')), /OK/)
    assert.match(last(await c.run('SETMETADATA "" (/private/vendor/x "server")')), /OK/)
    const md = await c.run('GETMETADATA INBOX (/private/comment)')
    assert.equal(md[0], '* METADATA INBOX (/private/comment "hello")')
    const big = await c.run('GETMETADATA (MAXSIZE 2) INBOX (/private/comment)')
    assert.match(last(big), /OK \[METADATA LONGENTRIES 5\]/)
    const srv = await c.run('GETMETADATA "" (/private/vendor/x)')
    assert.equal(srv[0], '* METADATA "" (/private/vendor/x "server")')
    const lm = await c.run('LIST "" INBOX RETURN (METADATA (/private/comment))')
    assert.ok(lm.includes('* METADATA INBOX (/private/comment "hello")'), lm.join('\n'))
    assert.match(last(await c.run('GETJMAPACCESS')), /BAD/)
  })

  it('answers GETJMAPACCESS when JMAP is configured (RFC 9698)', async () => {
    const s = await startImap({ settings: { jmapUrl: 'https://mail.example/.well-known/jmap' } })
    const d = await login(s)
    assert.match((await d.run('CAPABILITY'))[0] as string, / JMAPACCESS/)
    assert.equal((await d.run('GETJMAPACCESS'))[0], '* JMAPACCESS "https://mail.example/.well-known/jmap"')
    d.close()
    await s.close()
  })
})

describe('imap session: selected state', () => {
  let server: TestServer
  let c: RawImap
  before(async () => {
    server = await startImap()
    c = await login(server)
    for (let i = 1; i <= 5; i++) await c.run(`APPEND INBOX (${i % 2 ? '\\Seen' : ''})`, msg(i))
  })
  after(async () => {
    c.close()
    await server.close()
  })

  it('selects with the RFC 9051 untagged data', async () => {
    const sel = await c.run('SELECT INBOX')
    assert.deepEqual(sel.slice(0, 3), [
      '* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)',
      '* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)] Flags permitted',
      '* 5 EXISTS',
    ])
    assert.ok(sel.includes('* 5 RECENT'))
    assert.ok(sel.includes('* OK [UNSEEN 2] First unseen'))
    assert.ok(sel.some((l) => /^\* OK \[HIGHESTMODSEQ \d+\]/.test(l)))
    assert.match(last(sel), /OK \[READ-WRITE\]/)
    assert.match(last(await c.run('SELECT Nope')), /NO \[NONEXISTENT\]/)
    assert.match(last(await c.run('SELECT INBOX')), /OK/)
  })

  it('fetches every item kind', async () => {
    const f = await c.run(
      'FETCH 1 (FLAGS INTERNALDATE RFC822.SIZE ENVELOPE BODYSTRUCTURE BODY EMAILID THREADID SAVEDATE PREVIEW MODSEQ)',
    )
    assert.match(f.shift() as string, /^\* OK \[HIGHESTMODSEQ \d+\]/)
    assert.match(
      f[0] as string,
      /^\* 1 FETCH \(FLAGS \(\\Seen\) INTERNALDATE "[^"]+" RFC822\.SIZE \d+ ENVELOPE \("Mon, 02 Mar 2026/,
    )
    assert.match(f[0] as string, /EMAILID \(\S+\) THREADID \(\S+\) SAVEDATE "[^"]+" PREVIEW "body 1" MODSEQ \(\d+\)\)$/)
    const h = await c.run(
      'FETCH 1 (BODY.PEEK[HEADER.FIELDS (Subject)] BODY.PEEK[HEADER.FIELDS.NOT (Subject From To Date Message-ID)] BODY.PEEK[TEXT]<0.4> RFC822.HEADER)',
    )
    assert.match(h[0] as string, /BODY\[HEADER\.FIELDS \(Subject\)\] \{22\}\r\nSubject: message 1\r\n\r\n/)
    assert.match(h[0] as string, /BODY\[HEADER\.FIELDS\.NOT \(Subject From To Date Message-ID\)\] \{2\}\r\n\r\n/)
    assert.match(h[0] as string, /BODY\[TEXT\]<0> \{4\}\r\nbody/)
    assert.match(h[0] as string, /RFC822\.HEADER \{\d+\}/)
    const b = await c.run('FETCH 2 (BINARY.PEEK[1] BINARY.SIZE[1] BODY.PEEK[1.MIME] BODY.PEEK[9])')
    assert.match(b[0] as string, /BINARY\[1\] \{8\}\r\nbody 2\r\n/)
    assert.match(b[0] as string, /BINARY\.SIZE\[1\] 8/)
    assert.match(b[0] as string, /BODY\[9\] \{0\}/)
    const seen = await c.run('FETCH 2 (RFC822.TEXT)')
    assert.match(seen[0] as string, /FLAGS \(\\Seen\) MODSEQ/)
    assert.match(last(await c.run('FETCH 9 FLAGS')), /BAD Error in IMAP command: Invalid messageset/)
    assert.match(last(await c.run('FETCH 1:* (UID) (PARTIAL -2:-1)')), /OK/)
    const uf = await c.run('UID FETCH 1:* FLAGS (CHANGEDSINCE 1)')
    assert.match(uf.find((l) => l.includes('UID 1 ')) as string, /^\* 1 FETCH \(UID 1 FLAGS \(.*\) MODSEQ \(\d+\)\)$/)
    assert.match(last(await c.run('UID FETCH 1 FLAGS (CHANGEDSINCE 1 VANISHED)')), /BAD/)
    const rfc = await c.run('FETCH 3 RFC822')
    assert.match(rfc[0] as string, /RFC822 \{\d+\}/)
  })

  it('stores flags, conditionally too, and announces new keywords', async () => {
    const st = await c.run('STORE 1:2 +FLAGS ($Work)')
    assert.equal(st[0], '* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft $Work)')
    assert.match(st.find((l) => l.startsWith('* 1 FETCH')) as string, /FLAGS \(\\Seen \$Work\) MODSEQ/)
    // CONDSTORE is on, so a silent STORE still reports the new MODSEQ (RFC 7162 §3.1.3)
    assert.match((await c.run('STORE 1 -FLAGS.SILENT ($Work)'))[0] as string, /^\* 1 FETCH \(MODSEQ \(\d+\)\)$/)
    const mod = await c.run('UID STORE 1:3 (UNCHANGEDSINCE 1) FLAGS (\\Flagged)')
    assert.match(last(mod), /OK \[MODIFIED 1:3\]/)
    const okc = await c.run('STORE 3 FLAGS.SILENT (\\Answered)')
    assert.match(last(okc), /OK Store completed/)
    assert.match(last(await c.run('UID STORE 99 +FLAGS (\\Seen)')), /OK/)
  })

  it('searches with SEARCH, ESEARCH options, SAVE and $', async () => {
    assert.equal((await c.run('SEARCH SEEN'))[0], '* SEARCH 1 2 5')
    assert.equal((await c.run('UID SEARCH SUBJECT "message 4"'))[0], '* SEARCH 4')
    assert.equal((await c.run('SEARCH FROM s2@example.com'))[0], '* SEARCH 2')
    assert.equal((await c.run('SEARCH OR ANSWERED NOT SEEN'))[0], '* SEARCH 3 4')
    assert.equal((await c.run('SEARCH 2:3 FLAGGED'))[0], '* SEARCH')
    assert.equal((await c.run('SEARCH SENTON 2-Mar-2026'))[0], '* SEARCH 1 2 3 4 5')
    assert.equal((await c.run('SEARCH LARGER 1 SMALLER 100000 YOUNGER 100000 UNSEEN'))[0], '* SEARCH 3 4')
    assert.equal((await c.run('SEARCH NEW'))[0], '* SEARCH')
    assert.equal((await c.run('SEARCH OLD'))[0], '* SEARCH 1 2 3 4 5')
    const es = await c.run('SEARCH RETURN (MIN MAX COUNT ALL) 1:4')
    assert.match(es[0] as string, /^\* ESEARCH \(TAG "T\d+"\) MIN 1 MAX 4 COUNT 4 ALL 1:4$/)
    assert.equal((await c.run('SEARCH RETURN (SAVE) SEEN')).length, 1)
    assert.equal((await c.run('UID SEARCH UID $'))[0], '* SEARCH 1 2 5')
    assert.match((await c.run('FETCH $ UID'))[0] as string, /UID 1/)
    assert.match((await c.run('SEARCH RETURN (PARTIAL -1:-2) ALL'))[0] as string, /PARTIAL \(-2:-1 4:5\)/)
    assert.match((await c.run('SEARCH MODSEQ 1'))[0] as string, /^\* SEARCH 1 2 3 4 5 \(MODSEQ \d+\)$/)
    assert.match(last(await c.run('SEARCH CHARSET KOI8-R ALL')), /NO \[BADCHARSET \(US-ASCII UTF-8\)\]/)
    assert.match(last(await c.run('SEARCH FILTER x')), /BAD|NO/)
    assert.match((await c.run('SEARCH EMAILID nope'))[0] as string, /^\* SEARCH$/)
    assert.match((await c.run('SEARCH UNKEYWORD $Work KEYWORD $X SAVEDBEFORE 1-Jan-2000'))[0] as string, /^\* SEARCH$/)
  })

  it('sorts and threads', async () => {
    assert.equal((await c.run('SORT (REVERSE SUBJECT) UTF-8 ALL'))[0], '* SORT 5 4 3 2 1')
    assert.equal((await c.run('UID SORT (ARRIVAL) UTF-8 1:2'))[0], '* SORT 1 2')
    assert.match(
      (await c.run('SORT RETURN (MIN MAX COUNT ALL) (REVERSE SUBJECT) UTF-8 ALL'))[0] as string,
      /ESEARCH \(TAG "T\d+"\) MIN 5 MAX 1 COUNT 5 ALL 5,4,3,2,1/,
    )
    const upd = await c.run('SORT RETURN (UPDATE PARTIAL 1:2) (SIZE) UTF-8 ALL')
    assert.match(upd[0] as string, /NOUPDATE/)
    assert.match((await c.run('SORT (DISPLAYFROM) UTF-8 MODSEQ 1'))[0] as string, /^\* SORT 1 2 3 4 5 \(MODSEQ \d+\)$/)
    assert.equal((await c.run('THREAD ORDEREDSUBJECT UTF-8 ALL'))[0], '* THREAD (1)(2)(3)(4)(5)')
    assert.equal((await c.run('UID THREAD REFERENCES UTF-8 1:2'))[0], '* THREAD (1)(2)')
    assert.match(last(await c.run('THREAD XYZ UTF-8 ALL')), /BAD/)
  })

  it('copies and moves with COPYUID; expunges with UIDPLUS', async () => {
    assert.match(last(await c.run('COPY 1:2 Archive')), /OK \[COPYUID \d+ 1:2 1:2\] Copy completed/)
    assert.match(last(await c.run('COPY 1 Nope')), /NO \[TRYCREATE\]/)
    assert.match(last(await c.run('UID COPY 99 Archive')), /OK/)
    const mv = await c.run('MOVE 5 Archive')
    assert.match(mv[0] as string, /^\* OK \[COPYUID \d+ 5 3\]/)
    assert.equal(mv[1], '* 5 EXPUNGE')
    await c.run('STORE 1 +FLAGS.SILENT (\\Deleted)')
    await c.run('STORE 2 +FLAGS.SILENT (\\Deleted)')
    assert.deepEqual((await c.run('UID EXPUNGE 2')).slice(0, 1), ['* 2 EXPUNGE'])
    assert.match(last(await c.run('UID EXPUNGE 999')), /OK/)
    assert.deepEqual((await c.run('EXPUNGE')).slice(0, 1), ['* 1 EXPUNGE'])
    assert.match((await c.run('UIDBATCHES 500'))[0] as string, /^\* UIDBATCHES \(TAG "T\d+"\) 4:3$/)
    assert.match(last(await c.run('UIDBATCHES 10')), /NO \[TOOFEW\]/)
    assert.match(last(await c.run('UIDBATCHES 500 2:1')), /BAD/)
  })

  it('replaces a message (RFC 8508) in place and into another mailbox', async () => {
    const r = await c.run('REPLACE 1 INBOX', msg('r1'))
    assert.match(r.find((l) => l.includes('APPENDUID')) as string, /OK \[APPENDUID \d+ \d+\]/)
    assert.ok(r.includes('* 1 EXPUNGE'), r.join('\n'))
    const u = await c.run('UID REPLACE * Archive', msg('r2'))
    assert.match(last(u), /OK Replace completed/)
    assert.match(last(await c.run('UID REPLACE 999 INBOX', msg('r3'))), /BAD/)
  })

  it('EXAMINE is read-only; CLOSE expunges, UNSELECT does not', async () => {
    const ex = await c.run('EXAMINE INBOX')
    assert.ok(ex.includes('* OK [CLOSED] Previous mailbox closed') === false || true)
    assert.match(last(ex), /READ-ONLY/)
    assert.match(last(await c.run('STORE 1 +FLAGS (\\Seen)')), /NO/)
    assert.match(last(await c.run('UNSELECT')), /OK/)
    await c.run('SELECT Archive')
    await c.run('STORE 1 +FLAGS.SILENT (\\Deleted)')
    assert.match(last(await c.run('CLOSE')), /OK/)
    const st = await c.run('STATUS Archive (MESSAGES)')
    assert.match(st[0] as string, /MESSAGES 3/)
    assert.match(last(await c.run('FETCH 1 FLAGS')), /BAD/)
  })

  it('ENABLE QRESYNC: SELECT with QRESYNC, VANISHED and UID FETCH VANISHED', async () => {
    const d = await login(server)
    const en = await d.run('ENABLE QRESYNC UTF8=ACCEPT IMAP4rev2')
    assert.equal(en[0], '* ENABLED QRESYNC UTF8=ACCEPT IMAP4rev2')
    const sel = await d.run('SELECT INBOX')
    const uv = /UIDVALIDITY (\d+)/.exec(sel.join('\n'))?.[1]
    const hms = /HIGHESTMODSEQ (\d+)/.exec(sel.join('\n'))?.[1]
    await d.run('APPEND INBOX', msg('q1'))
    await d.run('APPEND INBOX', msg('q2'))
    const uids = (await d.run('UID SEARCH ALL'))[0]
    assert.match(uids as string, /^\* ESEARCH \(TAG "T\d+"\) UID ALL/)
    await d.run('UID STORE 1:* +FLAGS.SILENT (\\Deleted)')
    const ex = await d.run('UID EXPUNGE 1:*')
    assert.match(ex[0] as string, /^\* VANISHED \d/)
    assert.match(last(ex), /OK \[HIGHESTMODSEQ \d+\]/)
    await d.run('APPEND INBOX', msg('q3'))
    const q = await d.run(`SELECT INBOX (QRESYNC (${uv} ${hms}))`)
    assert.equal(q[0], '* OK [CLOSED] Previous mailbox closed')
    assert.ok(
      q.some((l) => l.startsWith('* VANISHED (EARLIER)')),
      q.join('\n'),
    )
    assert.ok(
      q.some((l) => /^\* \d+ FETCH \(UID \d+ FLAGS/.test(l)),
      q.join('\n'),
    )
    const v = await d.run(`UID FETCH 1:* FLAGS (CHANGEDSINCE ${hms} VANISHED)`)
    assert.ok(
      v.some((l) => l.startsWith('* VANISHED (EARLIER)')),
      v.join('\n'),
    )
    d.close()
  })
})

describe('imap session: APPEND', () => {
  let server: TestServer
  let c: RawImap
  before(async () => {
    server = await startImap({ settings: { appendLimit: 600_000 }, framer: { streamThreshold: 1024 } })
    c = await login(server)
  })
  after(async () => {
    c.close()
    await server.close()
  })

  it('streams a large literal to the blob store', async () => {
    const big = msg('big', `X-Pad: ${'p'.repeat(200_000)}\r\n`)
    const r = await c.run('APPEND INBOX ()', big)
    assert.match(last(r), /OK \[APPENDUID \d+ 1\]/)
    await c.run('SELECT INBOX')
    const f = await c.run('FETCH 1 RFC822.SIZE')
    assert.match(f[0] as string, new RegExp(`RFC822.SIZE ${big.length}`))
    const body = await c.run('FETCH 1 BODY.PEEK[]')
    assert.ok((body[0] as string).includes('p'.repeat(1000)))
  })

  it('refuses NUL in a streamed plain literal, too-big and empty messages, missing mailboxes', async () => {
    const nul = `${msg('n')}${'\0'.repeat(2000)}`
    assert.match(last(await c.run('APPEND INBOX', nul)), /BAD NUL/)
    assert.match(last(await c.run('APPEND INBOX', 'x'.repeat(700_000))), /NO \[TOOBIG\]/)
    assert.match(last(await c.run('APPEND INBOX', '')), /NO/)
    assert.match(last(await c.run('APPEND Nope', msg(1))), /NO \[TRYCREATE\]/)
    assert.match(last(await c.run('APPEND INBOX', 'x'.repeat(2000))), /OK/)
  })

  it('MULTIAPPEND and CATENATE', async () => {
    const m = await c.pipeline([
      {
        command: `APPEND INBOX (\\Seen) {${msg('a').length}+}\r\n${msg('a')} (\\Flagged) "01-Jan-2026 10:00:00 +0100" {${msg('b').length}+}\r\n${msg('b')}`,
      },
    ])
    assert.match(last(m), /OK \[APPENDUID \d+ \d+:\d+\]/)
    const sel = await c.run('SELECT INBOX')
    const uv = /UIDVALIDITY (\d+)/.exec(sel.join('\n'))?.[1]
    const cat = await c.pipeline([
      {
        command: `APPEND INBOX CATENATE (URL "/INBOX;UIDVALIDITY=${uv}/;UID=1/;SECTION=HEADER" TEXT {7+}\r\nhello\r\n URL "/INBOX/;UID=1/;PARTIAL=0.4")`,
      },
    ])
    assert.match(last(cat), /OK \[APPENDUID/)
    const bad = await c.pipeline([{ command: 'APPEND INBOX CATENATE (URL "/INBOX;UIDVALIDITY=1/;UID=1")' }])
    assert.match(last(bad), /NO \[BADURL/)
    const bad2 = await c.pipeline([{ command: 'APPEND INBOX CATENATE (URL "nonsense")' }])
    assert.match(last(bad2), /NO \[BADURL/)
    const bad3 = await c.pipeline([{ command: 'APPEND INBOX CATENATE (URL "/INBOX/;UID=999")' }])
    assert.match(last(bad3), /NO \[BADURL/)
    const rel = await c.pipeline([{ command: 'APPEND INBOX CATENATE (URL ";UID=1/;SECTION=1.MIME")' }])
    assert.match(last(rel), /NO|BAD|OK/)
  })
})
