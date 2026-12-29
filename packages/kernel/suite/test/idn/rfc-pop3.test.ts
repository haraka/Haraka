import assert from 'node:assert/strict'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { plain, Pop3Client, SmtpClient } from './support/wire.ts'

/** RFC 6856 (POP3 UTF-8) with the RFC 6858 surrogate message for a session in ASCII mode. */

const ANNA = { name: 'anna', password: 'anna-idn-password-1' }
const OTTO = { name: 'otto', password: 'pässwörd ünï-2' }
const NON_ASCII = /\P{ASCII}/u

let bed: Bed
before(async () => {
  bed = await startBed()
  await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  for (const who of [ANNA, OTTO])
    await bed.operator.directory.createPrincipal({
      kind: 'individual',
      name: who.name,
      emails: [`${who.name}@${IDN.a}`],
      password: who.password,
    })
  const sender = `jürgen@${IDN.u}`
  const message = [
    `From: Jürgen Müller <${sender}>`,
    `To: Anna <anna@${IDN.a}>`,
    'Subject: Grüße aus Zürich',
    'Message-ID: <utf8-1@example.org>',
    'Date: Mon, 28 Dec 2026 10:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8; name="Grüße.txt"',
    '',
    'line one',
    'line two',
    'line three',
    '',
  ].join('\n')
  const c = await SmtpClient.connect(bed.port('mx'))
  try {
    await c.ehlo()
    assert.match((await c.cmd(`MAIL FROM:<${sender}> SMTPUTF8`)).text, /^250 /)
    assert.match((await c.cmd(`RCPT TO:<anna@${IDN.a}>`)).text, /^250 /)
    assert.match((await c.data(message)).text, /^250 /)
  } finally {
    c.close()
  }
  for (let tries = 0; tries < 100; tries++) {
    const p = await login(false)
    const stat = (await p.cmd('STAT'))[0] ?? ''
    p.close()
    if (/^\+OK 1 /.test(stat)) break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
})
after(async () => {
  await bed.close()
})

async function login(utf8: boolean): Promise<Pop3Client> {
  const p = await Pop3Client.connect(bed.port('pop3'))
  if (utf8) assert.match((await p.cmd('UTF8'))[0] ?? '', /^\+OK/)
  assert.match((await p.cmd('USER anna'))[0] ?? '', /^\+OK/)
  assert.match((await p.cmd(`PASS ${ANNA.password}`))[0] ?? '', /^\+OK/)
  return p
}

/** The octets of a multi-line answer's body: the lines and their CRLF, without the terminator. */
const octets = (lines: string[]): number => lines.slice(1, -1).reduce((n, l) => n + Buffer.byteLength(l) + 2, 0)

describe('P1: RFC 6856 §2.1 and RFC 6858: a session without UTF8 gets the surrogate message', () => {
  it('RETR has only ASCII in its header, invalid addresses, an RFC 2047 subject and no unshowable parameter', async () => {
    const p = await login(false)
    const reply = await p.cmd('RETR 1', true)
    p.close()
    const header = reply.slice(1, reply.indexOf(''))
    assert.doesNotMatch(header.join('\n'), NON_ASCII)
    assert.match(header.join('\n'), /^From: .*<invalid@internationalized-address\.invalid>/m)
    assert.match(header.join('\n'), /^Subject: =\?UTF-8\?B\?/im)
    assert.match(header.join('\n'), /^Content-Type: text\/plain; charset=utf-8$/m)
    assert.deepEqual(reply.slice(reply.indexOf('') + 1, -1), ['line one', 'line two', 'line three', ''])
  })

  it('the octet count of RETR is the size of what is sent', async () => {
    const p = await login(false)
    const reply = await p.cmd('RETR 1', true)
    p.close()
    assert.match(reply[0] ?? '', new RegExp(`^\\+OK ${octets(reply)} octets`))
  })

  it('TOP counts body lines of the surrogate', async () => {
    const p = await login(false)
    const reply = await p.cmd('TOP 1 2', true)
    p.close()
    assert.doesNotMatch(reply.join('\n'), NON_ASCII)
    assert.deepEqual(reply.slice(reply.indexOf('') + 1, -1), ['line one', 'line two'])
  })

  it('in UTF-8 mode the message is sent as stored', async () => {
    const p = await login(true)
    const reply = (await p.cmd('RETR 1', true)).join('\n')
    p.close()
    assert.match(reply, /^Subject: Grüße aus Zürich$/m)
    assert.match(reply, /^From: Jürgen Müller <jürgen@bücher\.example>$/m)
  })

  it('LIST and UIDL answer in ASCII', async () => {
    const p = await login(false)
    const list = (await p.cmd('LIST', true)).join('\n')
    const uidl = (await p.cmd('UIDL', true)).join('\n')
    p.close()
    assert.doesNotMatch(list + uidl, NON_ASCII)
  })
})

describe('P2: RFC 6856 §2 the UTF8 capability and command', () => {
  it('CAPA lists UTF8 with the USER argument before login and UTF8 after; there is no LANG', async () => {
    const p = await Pop3Client.connect(bed.port('pop3'))
    const before = (await p.cmd('CAPA', true)).join('\n')
    assert.match(before, /^UTF8 USER$/m)
    assert.doesNotMatch(before, /^LANG/m)
    await p.cmd('USER anna')
    await p.cmd(`PASS ${ANNA.password}`)
    assert.match((await p.cmd('CAPA', true)).join('\n'), /^UTF8$/m)
    p.close()
  })

  it('UTF8 is accepted in the authorization state and refused after login', async () => {
    const p = await Pop3Client.connect(bed.port('pop3'))
    assert.match((await p.cmd('UTF8'))[0] ?? '', /^\+OK/)
    await p.cmd('USER anna')
    await p.cmd(`PASS ${ANNA.password}`)
    assert.match((await p.cmd('UTF8'))[0] ?? '', /^-ERR/)
    p.close()
  })

  it('UTF8 takes no argument', async () => {
    const p = await Pop3Client.connect(bed.port('pop3'))
    assert.match((await p.cmd('UTF8 x'))[0] ?? '', /^-ERR/)
    p.close()
  })

  it('STLS after UTF8 is refused', async () => {
    const p = await Pop3Client.connect(bed.port('pop3'))
    await p.cmd('UTF8')
    assert.match((await p.cmd('STLS'))[0] ?? '', /^-ERR/)
    p.close()
  })
})

describe('P3: RFC 6856 §2.2 UTF-8 credentials', () => {
  for (const [label, user] of Object.entries({
    'the U-label address': `otto@${IDN.u}`,
    'the A-label address': `otto@${IDN.a}`,
    'the NFD U-label address in upper case': `OTTO@${IDN.nfd.toUpperCase()}`,
  })) {
    for (const [passLabel, pass] of Object.entries({
      'NFC password': OTTO.password,
      'NFD password': OTTO.password.normalize('NFD'),
      'password with a no-break space': OTTO.password.replace(' ', '\u00a0'),
    })) {
      it(`USER/PASS: ${label} with the ${passLabel}, before and after UTF8`, async () => {
        for (const utf8 of [false, true]) {
          const p = await Pop3Client.connect(bed.port('pop3'))
          if (utf8) await p.cmd('UTF8')
          await p.cmd(`USER ${user}`)
          assert.match((await p.cmd(`PASS ${pass}`))[0] ?? '', /^\+OK/)
          p.close()
        }
      })
    }
  }

  it('AUTH PLAIN with the U-label address and the NFD password', async () => {
    const p = await Pop3Client.connect(bed.port('pop3'))
    const reply = await p.cmd(`AUTH PLAIN ${plain(`otto@${IDN.u}`, OTTO.password.normalize('NFD'))}`)
    assert.match(reply[0] ?? '', /^\+OK/)
    p.close()
  })

  it('a user name or password with octets that are not UTF-8 is refused', async () => {
    const socket = net.connect(bed.port('pop3'), '127.0.0.1')
    let received = ''
    socket.setEncoding('latin1')
    socket.on('data', (d: string) => {
      received += d
    })
    await new Promise<void>((resolve) => socket.once('connect', resolve))
    socket.write(Buffer.concat([Buffer.from('USER ott'), Buffer.from([0xff, 0xfe]), Buffer.from('\r\n')]))
    await new Promise((resolve) => setTimeout(resolve, 200))
    socket.destroy()
    assert.match(received, /-ERR [^\r\n]*UTF-8/)
  })

  it('a control character in the user name or the password is refused', async () => {
    const p = await Pop3Client.connect(bed.port('pop3'))
    assert.match((await p.cmd('USER ot\u0007to'))[0] ?? '', /^-ERR/)
    await p.cmd('USER otto')
    assert.match((await p.cmd('PASS pa\u0001ss'))[0] ?? '', /^-ERR/)
    p.close()
  })
})
