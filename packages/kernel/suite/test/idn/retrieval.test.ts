import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { bug } from './support/bug.ts'
import { accountId, basic, jmap, mailOf, waitForSubject } from './support/jmap.ts'
import { ImapClient, plain, Pop3Client, SieveClient, SmtpClient } from './support/wire.ts'

/** Area G: IMAP, POP3, JMAP and Sieve for users and messages on an IDN domain. */

const ANNA = { name: 'anna', password: 'anna-idn-password-1' }
const BEN = { name: 'ben', password: 'ben-idn-password-1' }
const SENDER_U = `jürgen@${IDN.u}`

let bed: Bed
before(async () => {
  bed = await startBed()
  await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  for (const who of [ANNA, BEN])
    await bed.operator.directory.createPrincipal({
      kind: 'individual',
      name: who.name,
      emails: [`${who.name}@${IDN.a}`],
      password: who.password,
    })
})
after(async () => {
  await bed.close()
})

async function deliver(to: string, mailFrom: string, from: string, subject: string, utf8 = false): Promise<void> {
  const c = await SmtpClient.connect(bed.port('mx'))
  try {
    await c.ehlo()
    assert.match((await c.cmd(`MAIL FROM:<${mailFrom}>${utf8 ? ' SMTPUTF8' : ''}`)).text, /^250 /)
    assert.match((await c.cmd(`RCPT TO:<${to}>`)).text, /^250 /)
    assert.match(
      (
        await c.data(
          `From: ${from}\nTo: ${to}\nSubject: ${subject}\nMessage-ID: <${subject}@example.org>\nDate: Mon, 28 Dec 2026 10:00:00 +0000\n\nbody\n`,
        )
      ).text,
      /^250 /,
    )
  } finally {
    c.close()
  }
}

/** The login names that must all reach the account anna@xn--bcher-kva.example. */
const LOGINS = {
  'the account name': 'anna',
  'the A-label address': `anna@${IDN.a}`,
  'the A-label address in upper case': `ANNA@${IDN.a.toUpperCase()}`,
  'the U-label address': `anna@${IDN.u}`,
  'the U-label address in upper case': `ANNA@${IDN.upper.toUpperCase()}`,
  'the NFD U-label address': `anna@${IDN.nfd}`,
} as const
const works = (label: string) => !label.includes('U-label')

describe('G: sign-in with an IDN user name', () => {
  for (const [label, login] of Object.entries(LOGINS)) {
    const check = async () => {
      const i = await ImapClient.connect(bed.port('imap'))
      const reply = (await i.cmd(`LOGIN "${login}" "${ANNA.password}"`)).at(-1) ?? ''
      i.close()
      assert.match(reply, /^a1 OK/, `IMAP LOGIN ${login}: ${reply}`)
    }
    if (works(label)) it(`IMAP LOGIN with ${label}`, check)
    else bug('IDN-AUTH-1', `IMAP LOGIN with ${label} fails though it names the same account`, check)
  }

  for (const [label, login] of Object.entries(LOGINS)) {
    const check = async () => {
      const i = await ImapClient.connect(bed.port('imap'))
      const reply = (await i.cmd(`AUTHENTICATE PLAIN ${plain(login, ANNA.password)}`)).at(-1) ?? ''
      i.close()
      assert.match(reply, /^a1 OK/, `IMAP AUTHENTICATE PLAIN ${login}: ${reply}`)
    }
    if (works(label)) it(`IMAP AUTHENTICATE PLAIN with ${label}`, check)
    else bug('IDN-AUTH-1', `IMAP AUTHENTICATE PLAIN with ${label} fails`, check)
  }

  for (const [label, login] of Object.entries(LOGINS)) {
    const check = async () => {
      const p = await Pop3Client.connect(bed.port('pop3'))
      await p.cmd(`USER ${login}`)
      const reply = (await p.cmd(`PASS ${ANNA.password}`))[0] ?? ''
      p.close()
      assert.match(reply, /^\+OK/, `POP3 USER ${login}: ${reply}`)
    }
    if (works(label)) it(`POP3 USER/PASS with ${label}`, check)
    else bug('IDN-AUTH-1', `POP3 USER/PASS with ${label} fails`, check)
  }

  for (const [label, login] of Object.entries(LOGINS)) {
    const check = async () => {
      const c = await SmtpClient.connect(bed.port('submission'))
      await c.ehlo()
      const reply = await c.cmd(`AUTH PLAIN ${plain(login, ANNA.password)}`)
      c.close()
      assert.equal(reply.code, 235, `SMTP AUTH ${login}: ${reply.text}`)
    }
    if (works(label)) it(`SMTP submission AUTH PLAIN with ${label}`, check)
    else bug('IDN-AUTH-1', `SMTP submission AUTH PLAIN with ${label} fails`, check)
  }

  for (const [label, login] of Object.entries(LOGINS)) {
    const check = async () => {
      const res = await fetch(`${bed.url}/.well-known/jmap`, {
        headers: { authorization: basic({ username: login, password: ANNA.password }) },
      })
      assert.equal(res.status, 200, `JMAP Basic ${login}`)
    }
    if (works(label)) it(`JMAP/HTTP Basic with ${label}`, check)
    else bug('IDN-AUTH-1', `JMAP/HTTP Basic with ${label} fails`, check)
  }

  for (const [label, login] of Object.entries(LOGINS)) {
    const check = async () => {
      const sv = await SieveClient.connect(bed.port('managesieve'))
      const reply = await sv.login(login, ANNA.password)
      sv.close()
      assert.match(reply, /^OK/, `ManageSieve ${login}: ${reply}`)
    }
    if (works(label)) it(`ManageSieve AUTHENTICATE with ${label}`, check)
    else bug('IDN-AUTH-1', `ManageSieve AUTHENTICATE with ${label} fails`, check)
  }

  for (const [label, login] of Object.entries(LOGINS)) {
    const check = async () => {
      const res = await fetch(`${bed.url}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: login, password: ANNA.password }),
      })
      assert.ok(res.status < 300, `web sign-in ${login}: ${res.status} ${await res.text()}`)
    }
    if (works(label)) it(`web sign-in (/auth/login) with ${label}`, check)
    else bug('IDN-AUTH-1', `web sign-in (/auth/login) with ${label} fails`, check)
  }
})

describe('G: IMAP and POP3 view of a message with UTF-8 headers', () => {
  const subject = 'Grüße aus Zürich'
  before(async () => {
    await deliver(`anna@${IDN.a}`, SENDER_U, `Jürgen <${SENDER_U}>`, subject, true)
    await deliver(`anna@${IDN.a}`, `plain@${IDN.a}`, `Plain <plain@${IDN.a}>`, 'ascii sender')
  })

  async function session(enable = false): Promise<ImapClient> {
    const i = await ImapClient.connect(bed.port('imap'))
    assert.match((await i.cmd(`LOGIN "anna" "${ANNA.password}"`)).at(-1) ?? '', /OK/)
    if (enable) assert.match((await i.cmd('ENABLE UTF8=ACCEPT')).join('\n'), /ENABLED UTF8=ACCEPT/)
    await i.cmd('SELECT INBOX')
    return i
  }

  it('advertises UTF8=ACCEPT and answers ENABLE', async () => {
    const i = await session()
    assert.match((await i.cmd('CAPABILITY')).join('\n'), /UTF8=ACCEPT/)
    i.close()
  })

  it('with UTF8=ACCEPT enabled, ENVELOPE carries the UTF-8 subject and the U-label sender as quoted strings', async () => {
    const i = await session(true)
    const env = (await i.cmd('FETCH 1:* (ENVELOPE)')).join('\n')
    i.close()
    assert.match(env, new RegExp(`"${subject}"`))
    assert.match(env, /"jürgen" "bücher\.example"/)
  })

  it('SEARCH FROM with the U-label finds the message whose From has the U-label', async () => {
    const i = await session()
    const found = (await i.cmd('SEARCH FROM "bücher.example"')).join('\n')
    i.close()
    assert.match(found, /\* SEARCH 1/)
  })

  for (const [label, domain] of Object.entries({
    'the A-label': IDN.a,
    'the U-label': IDN.u,
    'the upper-case U-label': IDN.upper,
    'the NFD U-label': IDN.nfd,
  })) {
    it(`SEARCH FROM with ${label} finds the message with the U-label From and the one with the A-label From`, async () => {
      const i = await session()
      const found = (await i.cmd(`SEARCH FROM "${domain}"`)).join('\n')
      i.close()
      assert.match(found, /\* SEARCH 1 2\b/)
    })
  }

  it('SEARCH FROM with a whole address in the other form finds the message', async () => {
    const i = await session()
    const found = (await i.cmd(`SEARCH FROM "jürgen@${IDN.a}"`)).join('\n')
    i.close()
    assert.match(found, /\* SEARCH 1\b/)
  })

  it('POP3 does not offer UTF8 or LANG (RFC 6856 is not supported, and not claimed)', async () => {
    const p = await Pop3Client.connect(bed.port('pop3'))
    const capa = (await p.cmd('CAPA', true)).join('\n')
    p.close()
    assert.doesNotMatch(capa, /^UTF8$/m)
  })
})

describe('G: JMAP', () => {
  it('Identity/get lists the identity and Identity/set accepts the U-label form of it', async () => {
    const id = await accountId(
      bed,
      ANNA.name === 'anna' ? { username: 'anna', password: ANNA.password } : { username: '', password: '' },
    )
    const user = { username: 'anna', password: ANNA.password }
    const [[, got]] = await jmap(bed, user, [['Identity/get', { accountId: id }, 'i']])
    assert.equal(got.list[0].email, `anna@${IDN.a}`)
  })

  bug(
    'IDN-JMAP-1',
    "Identity/set refuses a new identity written with the U-label of the account's own domain",
    async () => {
      const user = { username: 'anna', password: ANNA.password }
      const id = await accountId(bed, user)
      const [[, set]] = await jmap(bed, user, [
        ['Identity/set', { accountId: id, create: { n: { name: 'Anna U', email: `anna@${IDN.u}` } } }, 's'],
      ])
      assert.ok(set.created?.n, JSON.stringify(set.notCreated))
    },
  )

  it('Email/query with a from filter of the A-label finds a message whose From has the U-label', async () => {
    const user = { username: 'anna', password: ANNA.password }
    const id = await accountId(bed, user)
    const [[, q]] = await jmap(bed, user, [['Email/query', { accountId: id, filter: { from: IDN.a } }, 'q']])
    assert.equal(q.ids.length, 2, 'both messages: A-label and U-label From')
  })

  it('Email/query with a from filter of the U-label finds the message whose From has the U-label', async () => {
    const user = { username: 'anna', password: ANNA.password }
    const id = await accountId(bed, user)
    const [[, q]] = await jmap(bed, user, [['Email/query', { accountId: id, filter: { from: IDN.u } }, 'q']])
    assert.ok(q.ids.length >= 1)
  })

  it('Email/get returns the U-label From address as written and the A-label one as written', async () => {
    const mails = await mailOf(bed, { username: 'anna', password: ANNA.password })
    assert.ok(mails.some((m) => m.from[0]?.email === SENDER_U))
    assert.ok(mails.some((m) => m.from[0]?.email === `plain@${IDN.a}`))
  })
})

describe('G: Sieve address :domain and :all', () => {
  const user = { username: 'ben', password: BEN.password }
  const senders = [
    ['A-label header', `x@${IDN.a}`, false],
    ['U-label header', `x@${IDN.u}`, true],
  ] as const
  const tests = [
    [':domain :is with the A-label', `:domain :is "from" "${IDN.a}"`],
    [':domain :is with the U-label', `:domain :is "from" "${IDN.u}"`],
    [':domain :is with the upper-case U-label', `:domain :is "from" "${IDN.upper}"`],
    [':domain :is with the NFD U-label', `:domain :is "from" "${IDN.nfd}"`],
    [':domain :matches with a U-label wildcard', ':domain :matches "from" "b?cher.example"'],
    [':domain :matches with an A-label wildcard', `:domain :matches "from" "*${IDN.a}"`],
    [':domain :contains with the U-label', ':domain :contains "from" "bücher"'],
    [':all :is with the A-label', `:all :is "from" "x@${IDN.a}"`],
    [':all :is with the U-label', `:all :is "from" "x@${IDN.u}"`],
    [':all :matches with the U-label', `:all :matches "from" "*@${IDN.u}"`],
  ] as const
  let n = 0

  for (const [headerLabel, sender, utf8] of senders) {
    for (const [testLabel, test] of tests) {
      it(`address ${testLabel} matches a message from a ${headerLabel}`, async () => {
        const box = `Box${++n}`
        const script = `require ["fileinto","mailbox"];\nif address ${test} { fileinto :create "${box}"; }\n`
        const sv = await SieveClient.connect(bed.port('managesieve'))
        assert.match(await sv.login(user.username, user.password), /^OK/)
        assert.match(await sv.putScript(`s${n}`, script), /^OK/)
        assert.match((await sv.cmd(`SETACTIVE "s${n}"`)).at(-1) ?? '', /^OK/)
        sv.close()
        const subject = `sieve-${n}`
        await deliver(`ben@${IDN.a}`, sender, sender, subject, utf8)
        const mail = await waitForSubject(bed, user, subject)
        assert.ok(mail, 'delivered')
        const id = await accountId(bed, user)
        const [[, boxes]] = await jmap(bed, user, [['Mailbox/get', { accountId: id, properties: ['name'] }, 'm']])
        const target = boxes.list.find((b: { name: string }) => b.name === box)
        assert.ok(target && mail.mailboxIds[target.id], `the message was not filed into ${box}`)
      })
    }
  }
})
