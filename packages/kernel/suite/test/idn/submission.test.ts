import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { type Bed, type Held, IDN, startBed } from './support/bed.ts'
import { bug } from './support/bug.ts'
import { accountId, jmap, mailOf, waitForSubject } from './support/jmap.ts'
import { plain, SmtpClient } from './support/wire.ts'

/** Area D at protocol level: SMTP submission and JMAP EmailSubmission from and to IDN addresses. */

const ANNA = { username: 'anna', password: 'anna-idn-password-1' }
const BEN = { username: 'ben', password: 'ben-idn-password-1' }

let bed: Bed
before(async () => {
  bed = await startBed({ hold: true })
  await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  for (const [who, email] of [
    [ANNA, `anna@${IDN.a}`],
    [BEN, `ben@${IDN.a}`],
  ] as const)
    await bed.operator.directory.createPrincipal({
      kind: 'individual',
      name: who.username,
      emails: [email],
      password: who.password,
    })
})
after(async () => {
  await bed.close()
})

async function submit(opts: { mail: string; utf8?: boolean; rcpt: string[]; message: string }) {
  const c = await SmtpClient.connect(bed.port('submission'))
  try {
    await c.ehlo()
    assert.match((await c.cmd(`AUTH PLAIN ${plain(ANNA.username, ANNA.password)}`)).text, /^235 /)
    const mail = await c.cmd(`MAIL FROM:<${opts.mail}>${opts.utf8 ? ' SMTPUTF8' : ''}`)
    if (mail.code !== 250) return { stage: 'MAIL', text: mail.text }
    for (const r of opts.rcpt) {
      const rc = await c.cmd(`RCPT TO:<${r}>`)
      if (rc.code !== 250) return { stage: 'RCPT', text: rc.text }
    }
    const data = await c.data(opts.message)
    return { stage: 'DATA', text: data.text }
  } finally {
    c.close()
  }
}

const held = async (subject: string): Promise<Held | undefined> => {
  for (let i = 0; i < 20; i++) {
    const h = (await bed.held()).find((x) => x.raw.includes(subject))
    if (h) return h
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return undefined
}

describe('D: SMTP submission', () => {
  it('sends as the A-label address to the A-label of an outside IDN: queued for the A-label domain', async () => {
    const r = await submit({
      mail: `anna@${IDN.a}`,
      rcpt: ['x@xn--r8jz45g.xn--zckzah'],
      message: `From: anna@${IDN.a}\nTo: x@xn--r8jz45g.xn--zckzah\nSubject: sub-a-label\n\nbody\n`,
    })
    assert.match(r.text, /^250 /)
    const h = await held('sub-a-label')
    assert.deepEqual(h?.domains, ['xn--r8jz45g.xn--zckzah'])
  })

  it('queues a U-label recipient on an outside IDN under its A-label domain', async () => {
    const r = await submit({
      mail: `anna@${IDN.a}`,
      utf8: true,
      rcpt: ['x@例え.テスト'],
      message: `From: anna@${IDN.a}\nTo: x@例え.テスト\nSubject: sub-u-label\n\nbody\n`,
    })
    assert.match(r.text, /^250 /)
    const h = await held('sub-u-label')
    assert.deepEqual(h?.domains, ['xn--r8jz45g.xn--zckzah'])
  })

  bug(
    'IDN-SUB-1',
    'MAIL FROM the U-label of the user\'s own address (SMTPUTF8) is refused "not an address you may send as"',
    async () => {
      const r = await submit({
        mail: `anna@${IDN.u}`,
        utf8: true,
        rcpt: ['x@xn--r8jz45g.xn--zckzah'],
        message: `From: anna@${IDN.a}\nTo: x@example.org\nSubject: sub-mail-u\n\nbody\n`,
      })
      assert.equal(r.stage, 'DATA', r.text)
      assert.match(r.text, /^250 /)
    },
  )

  bug(
    'IDN-SUB-1',
    'a From header with the U-label of the user\'s own address is refused "not an address you may send as"',
    async () => {
      const r = await submit({
        mail: `anna@${IDN.a}`,
        utf8: true,
        rcpt: ['x@xn--r8jz45g.xn--zckzah'],
        message: `From: Anna <anna@${IDN.u}>\nTo: x@example.org\nSubject: sub-from-u\n\nbody\n`,
      })
      assert.match(r.text, /^250 /)
    },
  )

  it("accepts a From header with the upper-case A-label of the user's own domain", async () => {
    const r = await submit({
      mail: `anna@${IDN.a}`,
      rcpt: ['x@xn--r8jz45g.xn--zckzah'],
      message: `From: anna@${IDN.a.toUpperCase()}\nTo: x@example.org\nSubject: sub-from-upper\n\nbody\n`,
    })
    assert.match(r.text, /^250 /)
  })

  bug('IDN-SUB-1', "a From header with the NFD form of the user's own U-label domain is refused", async () => {
    const r = await submit({
      mail: `anna@${IDN.a}`,
      utf8: true,
      rcpt: ['x@xn--r8jz45g.xn--zckzah'],
      message: `From: anna@${IDN.nfd}\nTo: x@example.org\nSubject: sub-from-nfd\n\nbody\n`,
    })
    assert.match(r.text, /^250 /)
  })

  bug(
    'IDN-SUB-2',
    'a message to a local user addressed with the U-label domain is queued for the internet, not delivered locally',
    async () => {
      const r = await submit({
        mail: `anna@${IDN.a}`,
        utf8: true,
        rcpt: [`ben@${IDN.u}`],
        message: `From: anna@${IDN.a}\nTo: ben@${IDN.u}\nSubject: sub-local-u\n\nbody\n`,
      })
      assert.match(r.text, /^250 /)
      assert.ok(await waitForSubject(bed, BEN, 'sub-local-u'), 'not in the local inbox')
      assert.equal(
        (await bed.held()).some((h) => h.raw.includes('sub-local-u')),
        false,
        'queued for remote delivery',
      )
    },
  )

  it('delivers a message to a local user addressed with the A-label locally', async () => {
    const r = await submit({
      mail: `anna@${IDN.a}`,
      rcpt: [`ben@${IDN.a}`],
      message: `From: anna@${IDN.a}\nTo: ben@${IDN.a}\nSubject: sub-local-a\n\nbody\n`,
    })
    assert.match(r.text, /^250 /)
    assert.ok(await waitForSubject(bed, BEN, 'sub-local-a'))
  })
})

describe('D: JMAP sending (what the webmail does)', () => {
  let accId: string
  let draftBox: string
  let identity: string
  before(async () => {
    accId = await accountId(bed, ANNA)
    const [[, boxes]] = await jmap(bed, ANNA, [['Mailbox/get', { accountId: accId, properties: ['role'] }, 'm']])
    draftBox = boxes.list.find((m: { role: string }) => m.role === 'drafts').id
    const [[, ids]] = await jmap(bed, ANNA, [['Identity/get', { accountId: accId }, 'i']])
    identity = ids.list[0].id
  })

  async function send(from: string, to: string[], subject: string) {
    const [created, submission] = await jmap(bed, ANNA, [
      [
        'Email/set',
        {
          accountId: accId,
          create: {
            d: {
              mailboxIds: { [draftBox]: true },
              keywords: { $draft: true },
              from: [{ name: 'Anna', email: from }],
              to: to.map((email) => ({ email })),
              subject,
              textBody: [{ partId: 't', type: 'text/plain' }],
              bodyValues: { t: { value: 'hi' } },
            },
          },
        },
        'e',
      ],
      ['EmailSubmission/set', { accountId: accId, create: { s: { identityId: identity, emailId: '#d' } } }, 's'],
    ])
    return { created: created?.[1], submission: submission?.[1] }
  }

  it('the identity of an IDN user carries its address', async () => {
    const [[, ids]] = await jmap(bed, ANNA, [['Identity/get', { accountId: accId }, 'i']])
    assert.equal(ids.list.length, 1)
    assert.equal(domainOf(ids.list[0].email), IDN.a)
  })

  it('submits to the A-label of an outside IDN and queues the A-label domain', async () => {
    const { submission } = await send(`anna@${IDN.a}`, ['x@xn--r8jz45g.xn--zckzah'], 'jmap-a-label')
    assert.ok(submission?.created?.s, JSON.stringify(submission))
    assert.deepEqual((await held('jmap-a-label'))?.domains, ['xn--r8jz45g.xn--zckzah'])
  })

  bug('IDN-SUB-1', 'EmailSubmission/set with From the U-label of the identity is refused forbiddenFrom', async () => {
    const { submission } = await send(`anna@${IDN.u}`, [`ben@${IDN.a}`], 'jmap-from-u')
    assert.ok(submission?.created?.s, JSON.stringify(submission))
  })

  bug(
    'IDN-SUB-2',
    'a JMAP message to a local user written with the U-label domain goes to the remote queue and never reaches the local inbox',
    async () => {
      const { submission } = await send(`anna@${IDN.a}`, [`ben@${IDN.u}`], 'jmap-local-u')
      assert.ok(submission?.created?.s, JSON.stringify(submission))
      assert.ok(await waitForSubject(bed, BEN, 'jmap-local-u'), 'not in the local inbox')
    },
  )

  it('a JMAP message to a local user written with the A-label domain is delivered locally', async () => {
    const { submission } = await send(`anna@${IDN.a}`, [`ben@${IDN.a}`], 'jmap-local-a')
    assert.ok(submission?.created?.s)
    assert.ok(await waitForSubject(bed, BEN, 'jmap-local-a'))
  })

  bug(
    'IDN-OUT-1',
    'a UTF-8 recipient on an outside IDN is queued under its U-label domain: the MX lookup gets non-ASCII',
    async () => {
      const { submission } = await send(`anna@${IDN.a}`, ['x@例え.テスト'], 'jmap-cjk')
      assert.ok(submission?.created?.s, JSON.stringify(submission))
      assert.deepEqual((await held('jmap-cjk'))?.domains, ['xn--r8jz45g.xn--zckzah'])
    },
  )

  it('Email/get shows the address of a received message as it was written, from either form', async () => {
    const mails = await mailOf(bed, BEN)
    const m = mails.find((x) => x.subject === 'jmap-local-a')
    assert.equal(m?.from[0]?.email, `anna@${IDN.a}`)
  })
})

const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1)
