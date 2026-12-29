import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { basic } from './support/jmap.ts'
import { SmtpClient } from './support/wire.ts'

/** Area G: iMIP (RFC 6047) over mail for a calendar user on an IDN domain. */

const ANNA = { username: 'anna', password: 'anna-idn-password-1' }
const BEN = { username: 'ben', password: 'ben-idn-password-1' }
/** An external IDN: nobody here has an account on it. */
const OTHER = { u: 'münchen.example', a: 'xn--mnchen-3ya.example' }

let bed: Bed
const account: Record<string, string> = {}
before(async () => {
  bed = await startBed({
    hold: true,
    files: { 'dav.ini': '[main]\nallow_insecure=true\n\n[scheduling]\nrequire_aligned=false\ninbound=all\n' },
  })
  await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  for (const who of [ANNA, BEN]) {
    const p = await bed.operator.directory.createPrincipal({
      kind: 'individual',
      name: who.username,
      emails: [`${who.username}@${IDN.a}`],
      password: who.password,
    })
    account[who.username] = p.account as string
  }
})
after(async () => {
  await bed.close()
})

const dav = async (who: typeof ANNA, method: string, path: string, body = '', headers: Record<string, string> = {}) => {
  const res = await fetch(`${bed.url}${path}`, {
    method,
    headers: { authorization: basic(who), depth: '1', 'content-type': 'application/xml', ...headers },
    ...(body && { body }),
  })
  return { status: res.status, text: await res.text() }
}

const unfold = (s: string) => s.replaceAll(/\r?\n[ \t]/g, '')

function ical(method: string | null, lines: string[]): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//idn//EN',
    ...(method ? [`METHOD:${method}`] : []),
    'BEGIN:VEVENT',
    'DTSTAMP:20261201T100000Z',
    'DTSTART:20270105T100000Z',
    'DTEND:20270105T110000Z',
    ...lines,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')
}

/** An iMIP message arriving at the MX listener of the server. */
async function receive(to: string, from: string, method: string, body: string): Promise<void> {
  const c = await SmtpClient.connect(bed.port('mx'))
  try {
    await c.ehlo()
    const utf8 = /\P{ASCII}/u.test(from + to + body)
    assert.match((await c.cmd(`MAIL FROM:<${from}>${utf8 ? ' SMTPUTF8' : ''}`)).text, /^250 /)
    assert.match((await c.cmd(`RCPT TO:<${to}>`)).text, /^250 /)
    const message = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${method} ${Math.random().toString(36).slice(2)}`,
      `Message-ID: <${Math.random().toString(36).slice(2)}@imip.test>`,
      'Date: Mon, 28 Dec 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      `Content-Type: text/calendar; charset=utf-8; method=${method}`,
      '',
      body,
    ].join('\n')
    assert.match((await c.data(message)).text, /^250 /)
  } finally {
    c.close()
  }
}

async function eventsOf(who: typeof ANNA): Promise<string[]> {
  const home = `/dav/calendars/${account[who.username]}/default/`
  const list = await dav(
    who,
    'PROPFIND',
    home,
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>',
  )
  const names = [...list.text.matchAll(/<[^>]*href[^>]*>([^<]*\.ics)</g)].map((m) => m[1] as string)
  return Promise.all(names.map(async (n) => unfold((await dav(who, 'GET', n)).text)))
}

async function eventWith(who: typeof ANNA, uid: string, tries = 30): Promise<string | undefined> {
  for (let i = 0; i < tries; i++) {
    const found = (await eventsOf(who)).find((e) => e.includes(`UID:${uid}`))
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return undefined
}

describe('G: iMIP replies to an invitation of a local organizer', () => {
  const replyFrom = {
    'the A-label': OTHER.a,
    'the U-label': OTHER.u,
    'the upper-case U-label': OTHER.u.toUpperCase(),
    'the NFD U-label': 'mu\u0308nchen.example',
  }
  let n = 0
  for (const [label, domain] of Object.entries(replyFrom)) {
    it(`a reply written with ${label} of the attendee's domain updates the invited attendee`, async () => {
      const user = `zoe${++n}`
      const uid = `reply-${n}@suite.test`
      const invited = `mailto:${user}@${OTHER.u}`
      const put = await dav(
        BEN,
        'PUT',
        `/dav/calendars/${account.ben}/default/reply-${n}.ics`,
        ical(null, [
          `UID:${uid}`,
          'SUMMARY:Planning',
          `ORGANIZER;CN=Ben:mailto:ben@${IDN.a}`,
          `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:${invited}`,
        ]),
        { 'content-type': 'text/calendar' },
      )
      assert.ok(put.status < 300, `PUT ${put.status} ${put.text}`)

      const reply = ical('REPLY', [
        `UID:${uid}`,
        `ORGANIZER:mailto:ben@${IDN.a}`,
        `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${user}@${domain}`,
      ])
      await receive(`ben@${IDN.a}`, `${user}@${domain}`, 'REPLY', reply)

      for (let i = 0; i < 30; i++) {
        const stored = (await eventsOf(BEN)).find((e) => e.includes(`UID:${uid}`)) ?? ''
        if (/PARTSTAT=ACCEPTED/.test(stored)) return
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      assert.fail(`the reply of ${user}@${domain} did not reach the organizer's copy`)
    })
  }

  it('the invitation to the external IDN attendee is queued to the A-label address', async () => {
    const mine = (await bed.held()).filter((h) => h.raw.includes('method=REQUEST') && h.to[0]?.startsWith('zoe1@'))
    assert.deepEqual(
      mine.map((h) => h.to[0]),
      [`zoe1@${OTHER.a}`],
    )
  })
})

describe('G: iMIP invitations and updates arriving for a local attendee', () => {
  const organizerForms = { 'the A-label': OTHER.a, 'the U-label': OTHER.u }
  let n = 0
  for (const [firstLabel, first] of Object.entries(organizerForms)) {
    for (const [nextLabel, next] of Object.entries(organizerForms)) {
      it(`an invitation from an organizer written with ${firstLabel} is updated by one written with ${nextLabel}`, async () => {
        const uid = `request-${++n}@${OTHER.a}`
        const request = (domain: string, sequence: number, summary: string) =>
          ical('REQUEST', [
            `UID:${uid}`,
            `SEQUENCE:${sequence}`,
            `SUMMARY:${summary}`,
            `ORGANIZER:mailto:org@${domain}`,
            `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:anna@${IDN.u}`,
          ])
        await receive(`anna@${IDN.a}`, `org@${first}`, 'REQUEST', request(first, 0, 'First'))
        assert.match((await eventWith(ANNA, uid)) ?? '', /SUMMARY:First/)

        await receive(`anna@${IDN.a}`, `org@${next}`, 'REQUEST', request(next, 1, 'Second'))
        for (let i = 0; i < 30; i++) {
          if (/SUMMARY:Second/.test((await eventWith(ANNA, uid, 1)) ?? '')) return
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        assert.fail('the update did not reach the attendee copy')
      })
    }
  }
})
