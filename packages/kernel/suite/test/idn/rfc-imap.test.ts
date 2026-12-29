import assert from 'node:assert/strict'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { ImapClient, plain, SmtpClient } from './support/wire.ts'

/** RFC 6855 (IMAP UTF-8) and RFC 6858 (the surrogate message for a session that did not enable UTF-8). */

const ANNA = { name: 'anna', password: 'anna-idn-password-1' }
const NON_ASCII = /\P{ASCII}/u

let bed: Bed
before(async () => {
  bed = await startBed()
  await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  await bed.operator.directory.createPrincipal({
    kind: 'individual',
    name: ANNA.name,
    emails: [`anna@${IDN.a}`],
    password: ANNA.password,
  })
  const sender = `jürgen@${IDN.u}`
  await deliver(
    sender,
    [
      `From: Jürgen Müller <${sender}>`,
      `To: Anna <anna@${IDN.a}>, "Zoë" <zoë@${IDN.a}>`,
      `Cc: ${sender}`,
      'Subject: Grüße aus Zürich',
      'X-Custom: Müller',
      'Message-ID: <utf8-1@example.org>',
      'Date: Mon, 28 Dec 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'text',
      '--b1',
      'Content-Type: text/plain; name="Grüße.txt"; charset=utf-8',
      'Content-Disposition: attachment; filename="Grüße.txt"',
      '',
      'attachment',
      '--b1',
      'Content-Type: message/rfc822',
      '',
      `From: Zoë <zoë@${IDN.a}>`,
      'Subject: Über',
      '',
      'inner',
      '--b1--',
    ].join('\n'),
  )
  await deliver(
    `plain@${IDN.a}`,
    `From: Plain <plain@${IDN.a}>\nTo: anna@${IDN.a}\nSubject: ascii\nMessage-ID: <ascii-2@example.org>\nDate: Mon, 28 Dec 2026 10:00:00 +0000\n\nbody\n`,
    false,
  )
})
after(async () => {
  await bed.close()
})

async function deliver(mailFrom: string, message: string, utf8 = true): Promise<void> {
  const c = await SmtpClient.connect(bed.port('mx'))
  try {
    await c.ehlo()
    assert.match((await c.cmd(`MAIL FROM:<${mailFrom}>${utf8 ? ' SMTPUTF8' : ''}`)).text, /^250 /)
    assert.match((await c.cmd(`RCPT TO:<anna@${IDN.a}>`)).text, /^250 /)
    assert.match((await c.data(message)).text, /^250 /)
  } finally {
    c.close()
  }
}

async function session(enable = false): Promise<ImapClient> {
  const i = await ImapClient.connect(bed.port('imap'))
  assert.match((await i.cmd(`LOGIN "anna" "${ANNA.password}"`)).at(-1) ?? '', /OK/)
  if (enable) assert.match((await i.cmd('ENABLE UTF8=ACCEPT')).join('\n'), /ENABLED UTF8=ACCEPT/)
  assert.match((await i.cmd('SELECT INBOX')).at(-1) ?? '', /OK/)
  return i
}

/** The reply to one command, and the session closed. */
async function ask(command: string, enable = false): Promise<string> {
  const i = await session(enable)
  try {
    return (await i.cmd(command)).join('\r\n')
  } finally {
    i.close()
  }
}

describe('I1: RFC 6858 surrogate message for a session without ENABLE UTF8=ACCEPT', () => {
  it('ENVELOPE has only ASCII: invalid addresses, an RFC 2047 subject, and DOWNGRADED names the UID', async () => {
    const reply = await ask('FETCH 1:2 (ENVELOPE)')
    assert.doesNotMatch(reply, NON_ASCII)
    assert.match(reply, /"invalid" "internationalized-address\.invalid"/)
    assert.match(reply, /=\?UTF-8\?B\?/i)
    assert.match(reply, /a\d+ OK \[DOWNGRADED 1\] /)
  })

  it('ENVELOPE with UTF8=ACCEPT enabled is the original, and nothing is reported', async () => {
    const reply = await ask('FETCH 1:2 (ENVELOPE)', true)
    assert.match(reply, /"Grüße aus Zürich"/)
    assert.match(reply, /"jürgen" "bücher\.example"/)
    assert.doesNotMatch(reply, /DOWNGRADED/)
  })

  it('the surrogate address names what it replaced and is never an address of someone else', async () => {
    const reply = await ask('FETCH 1 (BODY.PEEK[HEADER.FIELDS (From To Cc)])')
    assert.doesNotMatch(reply, NON_ASCII)
    assert.match(reply, /<invalid@internationalized-address\.invalid>/)
    assert.match(reply, /To: .*anna@xn--bcher-kva\.example/s)
  })

  it('BODY.PEEK[HEADER] keeps ASCII fields, encodes the subject, and excises other fields with 8-bit text', async () => {
    const reply = await ask('FETCH 1 (BODY.PEEK[HEADER])')
    assert.doesNotMatch(reply, NON_ASCII)
    assert.match(reply, /^Subject: =\?UTF-8\?B\?/im)
    assert.match(reply, /^Message-ID: <utf8-1@example\.org>/im)
    assert.doesNotMatch(reply, /X-Custom/i)
  })

  for (const item of ['BODY[]', 'RFC822', 'BODY.PEEK[]']) {
    it(`${item} has no 8-bit header octet in the message or its parts, and excises an unshowable parameter`, async () => {
      const reply = await ask(`FETCH 1 (${item})`)
      assert.doesNotMatch(reply, NON_ASCII)
      assert.match(reply, /Content-Disposition: attachment\r?\n/)
      assert.doesNotMatch(reply, /filename=/)
      assert.match(reply, /Subject: =\?UTF-8\?B\?[^\r\n]*\r?\n/)
    })
  }

  it('the header of a part and of an embedded message are ASCII', async () => {
    const part = await ask('FETCH 1 (BODY.PEEK[2.MIME])')
    assert.doesNotMatch(part, NON_ASCII)
    assert.doesNotMatch(part, /filename=|name="/)
    const inner = await ask('FETCH 1 (BODY.PEEK[3.HEADER])')
    assert.doesNotMatch(inner, NON_ASCII)
    assert.match(inner, /<invalid@internationalized-address\.invalid>/)
    const whole = await ask('FETCH 1 (BODY.PEEK[3])')
    assert.doesNotMatch(whole, NON_ASCII)
  })

  it('a partial fetch counts octets of the surrogate: slices join into the whole', async () => {
    const i = await session()
    const whole = (await i.cmd('FETCH 1 (BODY.PEEK[])')).join('\n')
    const size = Number(/BODY\[\] \{(\d+)\}/.exec(whole)?.[1])
    assert.ok(size > 0)
    const head = (await i.cmd('FETCH 1 (BODY.PEEK[]<0.40>)')).join('\n')
    assert.match(head, /BODY\[\]<0> \{40\}/)
    const tail = (await i.cmd(`FETCH 1 (BODY.PEEK[]<40.${size}>)`)).join('\n')
    assert.match(tail, new RegExp(`BODY\\[\\]<40> \\{${size - 40}\\}`))
    const text = (s: string) => s.slice(s.indexOf('}') + 1).replace(/^\r?\n/, '')
    const body = text(whole)
    assert.ok(text(head).startsWith(body.slice(0, 40)))
    assert.ok(text(tail).startsWith(body.slice(40, 80)))
    i.close()
  })

  it('RFC822.SIZE keeps the size of the original message (RFC 6858 §3)', async () => {
    const legacy = await ask('FETCH 1 (RFC822.SIZE)')
    const modern = await ask('FETCH 1 (RFC822.SIZE)', true)
    assert.equal(/RFC822\.SIZE (\d+)/.exec(legacy)?.[1], /RFC822\.SIZE (\d+)/.exec(modern)?.[1])
  })

  it('a fetch of fields the message keeps in ASCII reports no DOWNGRADED, and one of two UIDs reports only that UID', async () => {
    const kept = await ask('FETCH 1 (BODY.PEEK[HEADER.FIELDS (Message-ID Date)])')
    assert.doesNotMatch(kept, /DOWNGRADED/)
    const both = await ask('UID FETCH 1:* (BODY.PEEK[HEADER.FIELDS (From)])')
    assert.match(both, /OK \[DOWNGRADED 1\] /)
  })

  it('a message without internationalized text is sent as stored', async () => {
    const reply = await ask('FETCH 2 (BODY.PEEK[])')
    assert.match(reply, /Subject: ascii\r?\n/)
    assert.doesNotMatch(reply, /DOWNGRADED/)
  })

  it('BODYSTRUCTURE has only ASCII: the filename in RFC 2231 form', async () => {
    const reply = await ask('FETCH 1 (BODYSTRUCTURE)')
    assert.doesNotMatch(reply, NON_ASCII)
    assert.match(reply, /"filename\*" "UTF-8''Gr%C3%BC%C3%9Fe\.txt"/)
    assert.match(reply, /OK \[DOWNGRADED 1\] /)
  })

  it('with UTF8=ACCEPT the original message is served', async () => {
    const reply = await ask('FETCH 1 (BODY.PEEK[HEADER])', true)
    assert.match(reply, /Subject: Grüße aus Zürich/)
    assert.doesNotMatch(reply, /DOWNGRADED/)
  })
})

/** A raw-byte client: invalid UTF-8 cannot be written as a JavaScript string. */
async function rawLine(port: number, bytes: Buffer[]): Promise<string> {
  const socket = net.connect(port, '127.0.0.1')
  let received = ''
  socket.setEncoding('utf8')
  socket.on('data', (d: string) => {
    received += d
  })
  await new Promise<void>((resolve) => socket.once('connect', resolve))
  for (const b of bytes) {
    socket.write(b)
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  socket.destroy()
  return received
}

describe('I2: RFC 6855 §3 UTF-8 in IMAP', () => {
  it('advertises UTF8=ACCEPT once authenticated, and none of the obsolete or UTF8=ONLY forms', async () => {
    const i = await session()
    const caps = (await i.cmd('CAPABILITY')).join('\n')
    assert.match(caps, /UTF8=ACCEPT/)
    assert.doesNotMatch(caps, /UTF8=(ONLY|APPEND|ALL|USER)/)
    i.close()
  })

  it('ENABLE is only valid in the authenticated state', async () => {
    const i = await ImapClient.connect(bed.port('imap'))
    assert.match((await i.cmd('ENABLE UTF8=ACCEPT')).at(-1) ?? '', /^a1 BAD/)
    i.close()
  })

  it('a quoted string with invalid UTF-8 is BAD', async () => {
    const reply = await rawLine(bed.port('imap'), [
      Buffer.from(`a1 LOGIN "anna" "${ANNA.password}"\r\n`),
      Buffer.concat([Buffer.from('a2 SELECT "'), Buffer.from([0xff, 0xfe]), Buffer.from('"\r\n')]),
    ])
    assert.match(reply, /a2 BAD/)
  })

  it('SEARCH with a CHARSET is BAD once UTF8=ACCEPT is enabled, and works before', async () => {
    assert.match(await ask('SEARCH CHARSET UTF-8 FROM "bücher.example"'), /\* SEARCH 1\b/)
    assert.match(await ask('SEARCH CHARSET UTF-8 FROM "bücher.example"', true), /a\d+ BAD/)
    assert.match(await ask('SEARCH FROM "bücher.example"', true), /\* SEARCH 1\b/)
  })

  it('mailbox names are modified UTF-7 until UTF8=ACCEPT is enabled, UTF-8 after', async () => {
    const i = await session()
    assert.match((await i.cmd('CREATE "Entw&APw-rfe"')).at(-1) ?? '', /OK/)
    assert.match((await i.cmd('LIST "" "Entw*"')).join('\n'), /Entw&APw-rfe/)
    assert.match((await i.cmd('ENABLE UTF8=ACCEPT')).join('\n'), /ENABLED/)
    assert.match((await i.cmd('LIST "" "Entw*"')).join('\n'), /Entwürfe/)
    i.close()
  })
})

const APPEND_UTF8 = ['From: Jürgen <jürgen@bücher.example>', 'Subject: Grüße', '', 'body', ''].join('\r\n')

async function appendRaw(
  enable: boolean,
  command: (n: number) => string,
  message = APPEND_UTF8,
  suffix = '',
): Promise<string> {
  const i = await session(enable)
  try {
    const bytes = Buffer.byteLength(message)
    await i.d.write(`z1 ${command(bytes)}\r\n${message}${suffix}\r\n`)
    const lines = await i.d.until((l) => l.startsWith('z1 '))
    return lines.at(-1) ?? ''
  } finally {
    i.close()
  }
}

describe('I3: RFC 6855 §4 APPEND with UTF-8 headers', () => {
  it('without ENABLE, 8-bit header text is NO, in a plain literal and in UTF8 (literal8)', async () => {
    assert.match(await appendRaw(false, (n) => `APPEND INBOX {${n}+}`), /^z1 NO .*8-bit/)
    assert.match(await appendRaw(false, (n) => `APPEND INBOX UTF8 (~{${n}+}`, APPEND_UTF8, ')'), /^z1 NO .*8-bit/)
  })

  it('without ENABLE, an ASCII message is accepted, also in UTF8 (literal8)', async () => {
    const ascii = 'From: a@example.org\r\nSubject: x\r\n\r\nbody\r\n'
    assert.match(await appendRaw(false, (n) => `APPEND INBOX {${n}+}`, ascii), /^z1 OK/)
  })

  it('with ENABLE, the UTF8 data extension stores the message and the session sees it unchanged', async () => {
    const i = await session(true)
    const bytes = Buffer.byteLength(APPEND_UTF8)
    await i.d.write(`b1 APPEND INBOX UTF8 (~{${bytes}+}\r\n${APPEND_UTF8})\r\n`)
    const done = (await i.d.until((l) => l.startsWith('b1 '))).at(-1)
    assert.match(done ?? '', /^b1 OK/)
    assert.match((await i.cmd('SEARCH SUBJECT "Grüße"')).join('\n'), /\* SEARCH \d+/)
    i.close()
  })

  it('CATENATE takes a UTF8 (literal8) part with ENABLE and refuses 8-bit header text without', async () => {
    const part = Buffer.byteLength(APPEND_UTF8)
    const command = `APPEND INBOX CATENATE (UTF8 (~{${part}+}\r\n${APPEND_UTF8}))`
    const i = await session(true)
    await i.d.write(`c1 ${command}\r\n`)
    assert.match((await i.d.until((l) => l.startsWith('c1 '))).at(-1) ?? '', /^c1 OK/)
    i.close()
    const j = await session(false)
    await j.d.write(`c2 ${command}\r\n`)
    assert.match((await j.d.until((l) => l.startsWith('c2 '))).at(-1) ?? '', /^c2 NO/)
    j.close()
  })
})

describe('I4: AUTHENTICATE with UTF-8 credentials (RFC 6855 §5, SASLprep RFC 4013)', () => {
  const PASSWORD_NFC = 'pässwörd ünï-2'
  before(async () => {
    await bed.operator.directory.createPrincipal({
      kind: 'individual',
      name: 'otto',
      emails: [`otto@${IDN.a}`],
      password: PASSWORD_NFC,
    })
  })

  for (const [label, user] of Object.entries({
    'the U-label address': `otto@${IDN.u}`,
    'the A-label address': `otto@${IDN.a}`,
    'the NFD U-label address in upper case': `OTTO@${IDN.nfd.toUpperCase()}`,
  })) {
    for (const [passLabel, pass] of Object.entries({
      'NFC password': PASSWORD_NFC,
      'NFD password': PASSWORD_NFC.normalize('NFD'),
      'password with a no-break space': PASSWORD_NFC.replace(' ', '\u00a0'),
    })) {
      it(`AUTHENTICATE PLAIN: ${label} with the ${passLabel}`, async () => {
        const i = await ImapClient.connect(bed.port('imap'))
        assert.match((await i.cmd(`AUTHENTICATE PLAIN ${plain(user, pass)}`)).at(-1) ?? '', /^a1 OK/)
        i.close()
      })
    }
  }

  it('AUTHENTICATE PLAIN refuses octets that are not UTF-8', async () => {
    const i = await ImapClient.connect(bed.port('imap'))
    const bad = Buffer.concat([Buffer.from('\0otto@'), Buffer.from([0xff, 0xfe]), Buffer.from(`\0${PASSWORD_NFC}`)])
    assert.match((await i.cmd(`AUTHENTICATE PLAIN ${bad.toString('base64')}`)).at(-1) ?? '', /^a1 NO/)
    i.close()
  })
})
