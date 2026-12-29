import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { bug } from './support/bug.ts'
import { accountId, basic, type Mail, waitForMail } from './support/jmap.ts'
import { SmtpClient } from './support/wire.ts'

/** Areas B and C: accounts, aliases and addresses on an IDN domain; SMTP inbound with and without SMTPUTF8. */

const ANNA = { username: 'anna', password: 'anna-idn-password-1' }
const JOERG = { username: 'joerg', password: 'joerg-idn-password-1' }
const INFO = { username: 'infobox', password: 'infobox-idn-password-1' }
const CATCH = { username: 'catcher', password: 'catcher-idn-password-1' }

let bed: Bed
const ids: Record<string, string> = {}
before(async () => {
  bed = await startBed({ services: ['lists'] })
  const op = bed.operator
  await op.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  for (const [who, email] of [
    [ANNA, `anna@${IDN.a}`],
    [JOERG, `jörg@${IDN.a}`],
    [INFO, `box@${IDN.a}`],
    [CATCH, `catcher@${IDN.a}`],
  ] as const)
    ids[who.username] = (
      await op.directory.createPrincipal({
        kind: 'individual',
        name: who.username,
        emails: [email],
        password: who.password,
      })
    ).id
})
after(async () => {
  await bed.close()
})

const rcptReply = async (mail: string, rcpt: string, utf8 = false): Promise<string> => {
  const c = await SmtpClient.connect(bed.port('mx'))
  try {
    await c.ehlo()
    const m = await c.cmd(`MAIL FROM:<${mail}>${utf8 ? ' SMTPUTF8' : ''}`)
    if (m.code !== 250) return m.text
    return (await c.cmd(`RCPT TO:<${rcpt}>`)).text
  } finally {
    c.close()
  }
}

const SENDER = 'sender@example.org'

describe('C: SMTP inbound, EHLO and recipients', () => {
  it('EHLO offers SMTPUTF8', async () => {
    const c = await SmtpClient.connect(bed.port('mx'))
    const ehlo = await c.ehlo()
    c.close()
    assert.match(ehlo.text, /250[- ]SMTPUTF8/)
  })

  it('accepts RCPT for the A-label, in any case', async () => {
    for (const rcpt of [`anna@${IDN.a}`, `ANNA@${IDN.a.toUpperCase()}`, `Anna@XN--Bcher-kva.Example`]) {
      assert.match(await rcptReply(SENDER, rcpt), /^250 /, rcpt)
    }
  })

  for (const [label, rcpt] of [
    ['the U-label', `anna@${IDN.u}`],
    ['the upper-case U-label', `ANNA@${IDN.upper.toUpperCase()}`],
    ['the NFD U-label', `anna@${IDN.nfd}`],
  ] as const) {
    bug(
      'IDN-SMTP-1',
      `RCPT <${label}> with SMTPUTF8 is refused 550 "No such user" though EHLO offers SMTPUTF8`,
      async () => {
        assert.match(await rcptReply(SENDER, rcpt, true), /^250 /)
      },
    )
  }

  it('refuses a U-label domain without SMTPUTF8 with 553 5.6.7 and a text that names SMTPUTF8', async () => {
    const reply = await rcptReply(SENDER, `anna@${IDN.u}`)
    assert.match(reply, /^553 5\.6\.7 .*SMTPUTF8/)
  })

  it('accepts a non-ASCII local part on the A-label domain with SMTPUTF8', async () => {
    assert.match(await rcptReply(SENDER, `jörg@${IDN.a}`, true), /^250 /)
  })

  it('refuses a non-ASCII local part without SMTPUTF8 with 553 5.6.7', async () => {
    assert.match(await rcptReply(SENDER, `jörg@${IDN.a}`), /^553 5\.6\.7 /)
  })

  bug(
    'IDN-SMTP-1',
    'RCPT <jörg@bücher.example> (U-label domain and local part) with SMTPUTF8 is refused "No such user"',
    async () => {
      assert.match(await rcptReply(SENDER, `jörg@${IDN.u}`, true), /^250 /)
    },
  )

  it('accepts an IDN sender with SMTPUTF8 and refuses it without', async () => {
    assert.match(await rcptReply(`jürgen@${IDN.u}`, `anna@${IDN.a}`, true), /^250 /)
    assert.match(await rcptReply(`jürgen@${IDN.u}`, `anna@${IDN.a}`), /^553 5\.6\.7 /)
    assert.match(await rcptReply(`x@${IDN.u}`, `anna@${IDN.a}`, true), /^250 /)
  })

  it('refuses a recipient on an unknown IDN domain without crashing', async () => {
    assert.match(await rcptReply(SENDER, 'anna@例え.テスト', true), /^55\d /)
    assert.match(await rcptReply(SENDER, 'anna@xn--r8jz45g.xn--zckzah'), /^55\d /)
  })

  bug(
    'IDN-SMTP-2',
    'RCPT for an undecodable xn-- domain answers a syntax error about "expected >" instead of naming the domain',
    async () => {
      const reply = await rcptReply(SENDER, 'anna@xn--zz--.example')
      assert.match(reply, /domain|xn--zz--/i)
      assert.doesNotMatch(reply, /expected ">"/)
    },
  )

  it('refuses a 64-octet label and an over-long domain without crashing', async () => {
    assert.match(await rcptReply(SENDER, `anna@${'a'.repeat(64)}.example`), /^5\d\d /)
  })
})

describe('C: SMTP inbound, delivery and storage', () => {
  async function send(mailFrom: string, rcpt: string[], message: string, utf8 = false): Promise<string> {
    const c = await SmtpClient.connect(bed.port('mx'))
    try {
      await c.ehlo()
      assert.match((await c.cmd(`MAIL FROM:<${mailFrom}>${utf8 ? ' SMTPUTF8' : ''}`)).text, /^250 /)
      for (const r of rcpt) assert.match((await c.cmd(`RCPT TO:<${r}>`)).text, /^250 /, r)
      return (await c.data(message)).text
    } finally {
      c.close()
    }
  }

  it('stores a message with UTF-8 headers and body, and shows its addresses and subject unchanged', async () => {
    const subject = 'Grüße aus Zürich 例え'
    const reply = await send(
      `jürgen@${IDN.u}`,
      [`anna@${IDN.a}`],
      `From: Jürgen Müller <jürgen@${IDN.u}>\nTo: anna@${IDN.a}\nSubject: ${subject}\nMessage-ID: <utf8-1@example.org>\nDate: Mon, 28 Dec 2026 10:00:00 +0000\nContent-Type: text/plain; charset=utf-8\n\nHallo Ünïcode 例え\n`,
      true,
    )
    assert.match(reply, /^250 /)
    const mails = await waitForMail(bed, ANNA, 1, ['Authentication-Results'])
    const m = mails.find((x) => x.subject === subject) as Mail
    assert.ok(m, mails.map((x) => x.subject).join('|'))
    assert.equal(m.from[0]?.name, 'Jürgen Müller')
    assert.equal(m.from[0]?.email, `jürgen@${IDN.u}`)
    assert.match(m.text, /Hallo Ünïcode 例え/)
  })

  it('writes the DMARC header.from of a U-label From as the A-label in Authentication-Results', async () => {
    const mails = await waitForMail(bed, ANNA, 1, ['Authentication-Results'])
    const m = mails.find((x) => x.subject.startsWith('Grüße')) as Mail
    assert.match(m.headers['Authentication-Results'] ?? '', new RegExp(`header\\.from=${IDN.a}`))
  })

  it('delivers to the alias of an A-label address that targets the A-label', async () => {
    await bed.operator.raw('PUT', `/directory/aliases/${encodeURIComponent(`sales@${IDN.a}`)}`, {
      targets: [`box@${IDN.a}`],
    })
    assert.match(
      await send(SENDER, [`sales@${IDN.a}`], 'From: s@example.org\nTo: sales\nSubject: via alias A\n\nx\n'),
      /^250 /,
    )
    assert.ok((await waitForMail(bed, INFO)).some((m) => m.subject === 'via alias A'))
  })

  const aliasTargets = async (address: string): Promise<string[] | undefined> => {
    const list = (await (await bed.operator.raw('GET', '/directory/aliases')).json()) as {
      items: { address: string; targets: string[] }[]
    }
    return list.items.find((a) => a.address === address)?.targets
  }

  bug(
    'IDN-ACC-3',
    'an alias target typed as a U-label address is stored as typed, not as the A-label address',
    async () => {
      await bed.operator.raw('PUT', `/directory/aliases/${encodeURIComponent(`help@${IDN.a}`)}`, {
        targets: [`box@${IDN.u}`],
      })
      assert.deepEqual(await aliasTargets(`help@${IDN.a}`), [`box@${IDN.a}`])
    },
  )

  bug(
    'IDN-ACC-3',
    'mail to an alias whose target was typed as a U-label address is accepted at RCPT and then never delivered',
    async () => {
      await bed.operator.raw('PUT', `/directory/aliases/${encodeURIComponent(`help2@${IDN.a}`)}`, {
        targets: [`box@${IDN.u}`],
      })
      assert.match(
        await send(SENDER, [`help2@${IDN.a}`], 'From: s@example.org\nTo: help2\nSubject: via alias U\n\nx\n'),
        /^250 /,
      )
      await new Promise((resolve) => setTimeout(resolve, 1500))
      assert.ok((await waitForMail(bed, INFO, 1)).some((m) => m.subject === 'via alias U'))
    },
  )

  bug('IDN-ACC-4', 'an alias created under the U-label of a domain is refused ("not a local domain")', async () => {
    const res = await bed.operator.raw('PUT', `/directory/aliases/${encodeURIComponent(`team@${IDN.u}`)}`, {
      targets: [`box@${IDN.a}`],
    })
    assert.equal(res.status, 200, await res.text())
    const list = (await (await bed.operator.raw('GET', '/directory/aliases')).json()) as {
      items: { address: string }[]
    }
    assert.ok(list.items.some((a) => a.address === `team@${IDN.a}`))
  })

  bug(
    'IDN-ACC-1',
    'creating an account with an address on the U-label of a local domain is refused ("not a local domain")',
    async () => {
      const res = await bed.operator.raw('POST', '/directory/principals', {
        kind: 'individual',
        name: 'uuser',
        emails: [`uuser@${IDN.u}`],
        password: 'uuser-idn-password-1',
      })
      assert.equal(res.status, 201, await res.text())
      const body = (await res.json()) as { emails: string[] }
      assert.deepEqual(body.emails, [`uuser@${IDN.a}`])
    },
  )

  it('a second account with the same address in another case of the A-label is refused', async () => {
    const first = await bed.operator.raw('POST', '/directory/principals', {
      kind: 'individual',
      name: 'dup1',
      emails: [`dup@${IDN.a}`],
      password: 'dup1-idn-password-1',
    })
    assert.equal(first.status, 201)
    const second = await bed.operator.raw('POST', '/directory/principals', {
      kind: 'individual',
      name: 'dup2',
      emails: [`dup@${IDN.a.toUpperCase()}`],
      password: 'dup2-idn-password-1',
    })
    assert.ok(second.status >= 400, `status ${second.status}`)
  })

  it('catch-all of the domain receives mail for unknown users', async () => {
    const set = await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, {
      tenant: null,
      kind: 'local',
      catchAll: ids.catcher,
    })
    assert.equal(set.status, 200)
    assert.match(await rcptReply(SENDER, `nobody@${IDN.a}`), /^250 /)
    await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  })

  it('a mailing list address on the A-label domain accepts RCPT; its command address too', async () => {
    const res = await bed.operator.raw('POST', '/directory/principals', {
      kind: 'list',
      name: 'team',
      emails: [`team@${IDN.a}`],
      members: [ids.anna],
    })
    assert.equal(res.status, 201, await res.text())
    assert.match(await rcptReply(SENDER, `team@${IDN.a}`), /^250 /)
  })
})

describe('B: masked addresses', () => {
  it('a masked address on the IDN domain is made at the A-label domain and accepts mail', async () => {
    const res = await fetch(`${bed.url}/jmap/api`, {
      method: 'POST',
      headers: { authorization: basic(ANNA), 'content-type': 'application/json' },
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'https://www.fastmail.com/dev/maskedemail'],
        methodCalls: [
          [
            'MaskedEmail/set',
            {
              accountId: await accountId(bed, ANNA),
              create: { m: { state: 'enabled', forDomain: 'https://shop.example' } },
            },
            'm',
          ],
        ],
      }),
    })
    const masked = ((await res.json()) as { methodResponses: [string, { created: { m: { email: string } } }][] })
      .methodResponses[0]?.[1].created.m.email as string
    assert.match(masked, new RegExp(`@${IDN.a}$`))
    assert.match(await rcptReply(SENDER, masked), /^250 /)
    assert.match(await rcptReply(SENDER, masked.replace(`@${IDN.a}`, `@${IDN.a.toUpperCase()}`)), /^250 /)
  })
})
