import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { groupwareParser, type JCal, type ParsedCalendar } from '#groupware'
import type { AccountId, PrincipalId } from 'haraka/core'
import { memoryKeyStore, dkimKey } from 'haraka/outbound'
import { generateKeyPairSync } from 'node:crypto'
import { MAX_EVENT_ATTENDEES, MAX_EXTERNAL_PER_HOUR } from '#dav'
import { FIXED_NOW, find, props, schedulingFixture, text } from './support.ts'

const ALICE = '/dav/calendars/acct-alice'
const BOB = '/dav/calendars/acct-bob'
const NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"'

const meeting = (lines: readonly string[] = [], attendees = ['bob@example.com', 'carol@remote.test']) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'BEGIN:VEVENT',
    'UID:meeting-1',
    'DTSTAMP:20260101T000000Z',
    'DTSTART:20260302T090000Z',
    'DTEND:20260302T100000Z',
    'SUMMARY:Planning',
    'SEQUENCE:0',
    'ORGANIZER;CN=Alice:mailto:alice@example.com',
    'ATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@example.com',
    ...attendees.map((a) => `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a}`),
    ...lines,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

/** The first stored object with this UID in an account (outside the inbox), parsed. */
async function copyOf(f: ReturnType<typeof schedulingFixture>, account: string, uid = 'meeting-1') {
  const store = await f.groupware.open(account as AccountId)
  for await (const page of store.query({ kind: 'calendar', collections: null, uid }, { data: true, parsed: true }))
    for (const o of page)
      return { object: o, text: new TextDecoder().decode(o.data), ical: (o.parsed as ParsedCalendar).ical }
  return null
}

/** An event stored directly, as one written before the attendee limit was. */
async function legacy(
  f: ReturnType<typeof schedulingFixture>,
  uid: string,
  n: number,
  text = meeting(
    [],
    Array.from({ length: n }, (_, i) => `r${i}@remote.test`),
  ).replace('meeting-1', uid),
): Promise<void> {
  const store = await f.groupware.open('acct-alice' as AccountId)
  const calendar = (await store.collections('calendar')).find((c) => c.role === 'default')
  const bytes = new TextEncoder().encode(text)
  const parsed = groupwareParser.parseObject('calendar', bytes, `${uid}.ics`, { window: { start: 0, end: 0 } })
  await store.put(calendar?.id as never, `${uid}.ics`, bytes, parsed, {
    precondition: { type: 'absent' },
    contentType: 'text/calendar; charset=utf-8',
    origin: { via: 'caldav', session: null, principal: null },
  })
}

async function inboxOf(f: ReturnType<typeof schedulingFixture>, account: string): Promise<string[]> {
  const store = await f.groupware.open(account as AccountId)
  const inbox = (await store.collections('calendar')).find((c) => c.role === 'inbox')
  const out: string[] = []
  for await (const page of store.get(inbox?.id as never, null, { data: true }))
    for (const o of page) out.push(new TextDecoder().decode(o.data))
  return out
}

async function bodyOf(f: ReturnType<typeof schedulingFixture>, id: never): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  for await (const c of await f.queue.body(id)) chunks.push(c)
  return Buffer.concat(chunks)
}

const unfold = (s: string) => s.replace(/\r\n[ \t]/g, '')

const partstatOf = (ical: JCal, who: string) =>
  ical[2].flatMap((c) => c[1]).find((p) => p[0] === 'attendee' && String(p[3]).toLowerCase() === `mailto:${who}`)?.[1]
    .partstat

describe('implicit scheduling over CalDAV (RFC 6638 §3.2)', () => {
  it('invites a local attendee into their calendar and inbox, an external one by iMIP, and records SCHEDULE-STATUS', async () => {
    const f = schedulingFixture()
    const put = await f.request('PUT', `${ALICE}/default/m.ics`, {
      body: meeting(),
      headers: { 'content-type': 'text/calendar' },
    })
    assert.equal(put.status, 201)
    assert.equal(put.headers.get('etag'), null)
    assert.match(put.headers.get('schedule-tag') ?? '', /^"S/)
    const bob = await copyOf(f, 'acct-bob')
    assert.ok(bob)
    assert.match(bob.text, /SUMMARY:Planning/)
    assert.doesNotMatch(bob.text, /METHOD/)
    assert.equal((await inboxOf(f, 'acct-bob')).filter((t) => /METHOD:REQUEST/.test(t)).length, 1)
    assert.equal(f.applied.length, 1)
    assert.equal(f.applied[0]?.type, 'created')
    const queued = await f.queue.list({}, { limit: 10 })
    assert.equal(queued.items.length, 1)
    assert.equal(queued.items[0]?.rcpts[0]?.address.address, 'carol@remote.test')
    const mail = new TextDecoder().decode(await bodyOf(f, queued.items[0]?.id as never))
    assert.match(mail, /Content-Type: text\/calendar; charset=utf-8; method=REQUEST/)
    assert.match(mail, /Subject: Invitation: Planning/)
    const stored = await (await f.request('GET', `${ALICE}/default/m.ics`)).text().then(unfold)
    assert.match(stored, /SCHEDULE-STATUS=1\.2[;:].*mailto:bob@example\.com/)
    assert.match(stored, /SCHEDULE-STATUS=1\.1[;:].*mailto:carol@remote\.test/)
  })

  it("applies an attendee's PARTSTAT change to the organizer's copy without moving its Schedule-Tag", async () => {
    const f = schedulingFixture()
    const put = await f.request('PUT', `${ALICE}/default/m.ics`, { body: meeting([], ['bob@example.com']) })
    const tag = put.headers.get('schedule-tag')
    const bob = await copyOf(f, 'acct-bob')
    assert.ok(bob)
    const accepted = bob.text.replace(
      /PARTSTAT=NEEDS-ACTION(;RSVP=TRUE)?:mailto:bob@example.com/,
      'PARTSTAT=ACCEPTED:mailto:bob@example.com',
    )
    const r = await f.request('PUT', `${BOB}/default/${bob.object.name}`, { user: 'bob', body: accepted })
    assert.equal(r.status, 204)
    const alice = await copyOf(f, 'acct-alice')
    assert.equal(partstatOf(alice?.ical as JCal, 'bob@example.com'), 'ACCEPTED')
    assert.equal(`"${alice?.object.scheduleTag}"`, tag)
    assert.equal((await inboxOf(f, 'acct-alice')).filter((t) => /METHOD:REPLY/.test(t)).length, 1)
    // unchanged again: nothing is sent
    const before = f.applied.length
    await f.request('PUT', `${BOB}/default/${bob.object.name}`, { user: 'bob', body: accepted })
    assert.equal(f.applied.length, before)
  })

  it('updates attendees on significant changes only, tells added ones, and cancels on removal and delete', async () => {
    const f = schedulingFixture()
    await f.request('PUT', `${ALICE}/default/m.ics`, { body: meeting([], ['bob@example.com']) })
    const queuedBefore = (await f.queue.list({}, { limit: 50 })).items.length
    // a new DTSTAMP is not significant: nobody hears about it
    await f.request('PUT', `${ALICE}/default/m.ics`, {
      body: meeting([], ['bob@example.com']).replace('DTSTAMP:20260101T000000Z', 'DTSTAMP:20260102T000000Z'),
    })
    assert.equal(f.applied.length, 1)
    // an added external attendee gets a REQUEST, bob does not
    await f.request('PUT', `${ALICE}/default/m.ics`, { body: meeting([], ['bob@example.com', 'dave@remote.test']) })
    assert.equal(f.applied.length, 1)
    assert.equal((await f.queue.list({}, { limit: 50 })).items.length, queuedBefore + 1)
    // moved: everyone gets the update
    await f.request('PUT', `${ALICE}/default/m.ics`, {
      body: meeting(['LOCATION:Room 2'], ['bob@example.com', 'dave@remote.test']).replace('SEQUENCE:0', 'SEQUENCE:1'),
    })
    assert.match((await copyOf(f, 'acct-bob'))?.text ?? '', /LOCATION:Room 2/)
    // bob removed: he gets CANCEL
    await f.request('PUT', `${ALICE}/default/m.ics`, {
      body: meeting(['LOCATION:Room 2'], ['dave@remote.test']).replace('SEQUENCE:0', 'SEQUENCE:2'),
    })
    assert.match((await copyOf(f, 'acct-bob'))?.text ?? '', /STATUS:CANCELLED/)
    const del = await f.request('DELETE', `${ALICE}/default/m.ics`)
    assert.equal(del.status, 204)
    const mails = (await f.queue.list({}, { limit: 50 })).items
    const last = new TextDecoder().decode(await bodyOf(f, mails.at(-1)?.id as never))
    assert.match(last, /method=CANCEL/)
  })

  it('sends a DECLINED reply when an attendee deletes their copy', async () => {
    const f = schedulingFixture()
    await f.request('PUT', `${ALICE}/default/m.ics`, { body: meeting([], ['bob@example.com']) })
    const bob = await copyOf(f, 'acct-bob')
    await f.request('DELETE', `${BOB}/default/${bob?.object.name}`, { user: 'bob' })
    assert.equal(partstatOf((await copyOf(f, 'acct-alice'))?.ical as JCal, 'bob@example.com'), 'DECLINED')
  })

  it('leaves SCHEDULE-AGENT=CLIENT objects and attendees alone and honours SCHEDULE-FORCE-SEND', async () => {
    const f = schedulingFixture()
    const client = meeting([], ['bob@example.com']).replace(
      'ORGANIZER;CN=Alice:',
      'ORGANIZER;CN=Alice;SCHEDULE-AGENT=CLIENT:',
    )
    const put = await f.request('PUT', `${ALICE}/default/c.ics`, { body: client.replace('meeting-1', 'client-1') })
    assert.ok(put.headers.get('etag'))
    assert.equal(await copyOf(f, 'acct-bob', 'client-1'), null)
    const skip = meeting([], []).replace(
      'END:VEVENT',
      'ATTENDEE;SCHEDULE-AGENT=NONE:mailto:bob@example.com\r\nEND:VEVENT',
    )
    await f.request('PUT', `${ALICE}/default/s.ics`, { body: skip.replace('meeting-1', 'skip-1') })
    assert.equal(await copyOf(f, 'acct-bob', 'skip-1'), null)
    await f.request('PUT', `${ALICE}/default/m.ics`, { body: meeting([], ['bob@example.com']) })
    const forced = meeting([], []).replace(
      'END:VEVENT',
      'ATTENDEE;SCHEDULE-FORCE-SEND=REQUEST:mailto:bob@example.com\r\nEND:VEVENT',
    )
    await f.request('PUT', `${ALICE}/default/m.ics`, { body: forced })
    assert.equal(f.applied.length, 2)
    assert.doesNotMatch(
      await (await f.request('GET', `${ALICE}/default/m.ics`)).text().then(unfold),
      /SCHEDULE-FORCE-SEND/,
    )
  })

  it('refuses growing an event past MAX_EVENT_ATTENDEES, and lets an event already past it change', async () => {
    const f = schedulingFixture()
    const remote = (n: number) => Array.from({ length: n }, (_, i) => `r${i}@remote.test`)
    const first = await f.request('PUT', `${ALICE}/default/m.ics`, { body: meeting([], remote(MAX_EVENT_ATTENDEES)) })
    assert.equal(first.status, 201)
    const grown = await f.request('PUT', `${ALICE}/default/m.ics`, {
      body: meeting([], remote(2 * MAX_EVENT_ATTENDEES)),
    })
    assert.equal(grown.status, 403)
    assert.match(await grown.text(), /max-attendees-per-instance/)
    assert.equal((await f.queue.list({}, { limit: 500 })).items.length, MAX_EVENT_ATTENDEES)
    const fresh = await f.request('PUT', `${ALICE}/default/n.ics`, {
      body: meeting([], remote(MAX_EVENT_ATTENDEES + 1)).replace('meeting-1', 'meeting-2'),
    })
    assert.equal(fresh.status, 403)
    // an event stored before the limit: changing it without adding anyone is allowed
    await legacy(f, 'legacy-1', 150)
    const moved = await f.request('PUT', `${ALICE}/default/legacy-1.ics`, {
      body: meeting(['LOCATION:Room 2'], remote(150))
        .replace('meeting-1', 'legacy-1')
        .replace('SEQUENCE:0', 'SEQUENCE:1'),
    })
    assert.equal(moved.status, 204)
  })

  it('lets an attendee create and answer its copy of an invitation past MAX_EVENT_ATTENDEES', async () => {
    const f = schedulingFixture()
    const invitation = (partstat: string) =>
      meeting(
        [],
        Array.from({ length: 149 }, (_, i) => `g${i}@remote.test`),
      )
        .replace('meeting-1', 'big-invite')
        .replace('ORGANIZER;CN=Alice:mailto:alice@example.com', 'ORGANIZER:mailto:org@remote.test')
        .replace(
          'ATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@example.com',
          `ATTENDEE;PARTSTAT=${partstat}:mailto:alice@example.com`,
        )
    // the attendee's own copy, created by the client: it invites nobody, so the limit is not its to meet
    const created = await f.request('PUT', `${ALICE}/default/big-invite.ics`, { body: invitation('ACCEPTED') })
    assert.equal(created.status, 201)
    const queued = (await f.queue.list({}, { limit: 10 })).items
    assert.deepEqual(
      queued.map((q) => [(q.notes.imip as { method: string }).method, q.rcpts[0]?.address.address]),
      [['REPLY', 'org@remote.test']],
    )
  })

  it("keeps the server's SCHEDULE-STATUS over a client's, and cancels only the invitations that went out", async () => {
    const f = schedulingFixture()
    const attendee = (who: string, status: string) =>
      `ATTENDEE;PARTSTAT=NEEDS-ACTION;SCHEDULE-STATUS=${status}:mailto:${who}@remote.test`
    const lines = (sent: string, refused: string) => [attendee('sent', sent), attendee('refused', refused)]
    await legacy(f, 'status-1', 0, meeting(lines('1.1', '5.3'), []).replace('meeting-1', 'status-1'))
    // a client strips one status and claims the refused invitation went out; only DTSTAMP changed, nothing is sent
    const echoed = meeting(lines('1.1', '1.1'), [])
      .replace('meeting-1', 'status-1')
      .replace(';SCHEDULE-STATUS=1.1:mailto:sent', ':mailto:sent')
      .replace('DTSTAMP:20260101T000000Z', 'DTSTAMP:20260102T000000Z')
    assert.equal((await f.request('PUT', `${ALICE}/default/status-1.ics`, { body: echoed })).status, 204)
    const stored = unfold(await (await f.request('GET', `${ALICE}/default/status-1.ics`)).text())
    assert.match(stored, /SCHEDULE-STATUS=1\.1:mailto:sent@/)
    assert.match(stored, /SCHEDULE-STATUS=5\.3:mailto:refused@/)
    assert.equal((await f.request('DELETE', `${ALICE}/default/status-1.ics`)).status, 204)
    const queued = (await f.queue.list({}, { limit: 10 })).items
    assert.deepEqual(
      queued.map((q) => q.rcpts[0]?.address.address),
      ['sent@remote.test'],
    )
  })

  it('sends at most MAX_EXTERNAL_PER_HOUR external invitations in any hour per account, as SCHEDULE-STATUS 5.3 past it', async () => {
    const hour = 3_600_000
    let now = FIXED_NOW + hour - 1000
    const f = schedulingFixture({ now: () => now })
    const invite = (n: number) =>
      f.request('PUT', `${ALICE}/default/e${n}.ics`, {
        body: meeting(
          [],
          Array.from({ length: 100 }, (_, i) => `r${n}x${i}@remote.test`),
        ).replace('meeting-1', `event-${n}`),
      })
    const refused = async (n: number) =>
      unfold(await (await f.request('GET', `${ALICE}/default/e${n}.ics`)).text()).match(/SCHEDULE-STATUS=5\.3/g)
        ?.length ?? 0
    const queued = async () => (await f.queue.list({}, { limit: 1000 })).items.length
    const per = MAX_EXTERNAL_PER_HOUR / 100
    for (let n = 0; n < per; n++) assert.equal((await invite(n)).status, 201)
    assert.equal((await invite(per)).status, 201)
    assert.equal(await refused(per), 100)
    assert.equal(await queued(), MAX_EXTERNAL_PER_HOUR)
    assert.ok(f.schedulerLog.some((l) => /over the hourly limit/.test(l)))
    // bob is local: no budget needed
    const local = await f.request('PUT', `${ALICE}/default/l.ics`, {
      body: meeting([], ['bob@example.com']).replace('meeting-1', 'local-1'),
    })
    assert.equal(local.status, 201)
    assert.ok(await copyOf(f, 'acct-bob', 'local-1'))
    // two seconds later, in the next clock hour: the last hour still holds the 500
    now += 2000
    await invite(per + 1)
    assert.equal(await refused(per + 1), 100)
    assert.equal(await queued(), MAX_EXTERNAL_PER_HOUR)
    now += hour / 2
    await invite(per + 2)
    assert.equal(await refused(per + 2), 0)
    assert.equal(await queued(), MAX_EXTERNAL_PER_HOUR + 100)
  })

  it('holds the CANCELs of a large legacy event over the coming hours, counting them against later sends', async () => {
    const hour = 3_600_000
    let now = FIXED_NOW
    const f = schedulingFixture({ now: () => now })
    const held: (number | undefined)[] = []
    const enqueue = f.queue.enqueue.bind(f.queue)
    f.queue.enqueue = async (req, signal) => {
      held.push(req.holdUntil)
      return enqueue(req, signal)
    }
    await legacy(f, 'big', 2000)
    assert.equal((await f.request('DELETE', `${ALICE}/default/big.ics`)).status, 204)
    assert.equal(held.length, 2000)
    assert.equal(held.filter((h) => h === undefined).length, MAX_EXTERNAL_PER_HOUR)
    const times = held.map((h) => h ?? FIXED_NOW).sort((x, y) => x - y)
    let busiest = 0
    for (let i = 0, j = 0; i < times.length; i++) {
      while (j < times.length && (times[j] as number) < (times[i] as number) + hour) j++
      busiest = Math.max(busiest, j - i)
    }
    assert.equal(busiest, MAX_EXTERNAL_PER_HOUR)
    assert.ok(f.schedulerLog.some((l) => /1500 recipients held/.test(l)))
    // the held CANCELs take the coming hours: a new invitation now, or an hour and a half on, waits
    for (const at of [FIXED_NOW, FIXED_NOW + hour + hour / 2]) {
      now = at
      const uid = `late-${at}`
      assert.equal(
        (
          await f.request('PUT', `${ALICE}/default/${uid}.ics`, {
            body: meeting([], ['late@remote.test']).replace('meeting-1', uid),
          })
        ).status,
        201,
      )
      assert.match(unfold(await (await f.request('GET', `${ALICE}/default/${uid}.ics`)).text()), /SCHEDULE-STATUS=5\.3/)
    }
  })

  it('answers free-busy requests posted to the outbox (RFC 6638 §5)', async () => {
    const f = schedulingFixture()
    await f.request('PUT', `${BOB}/default/b.ics`, {
      user: 'bob',
      body: meeting([], [])
        .replace('meeting-1', 'busy-1')
        .replace(/ORGANIZER[^\r]*\r\n/, '')
        .replace(/ATTENDEE[^\r]*\r\n/g, ''),
    })
    const request = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//test//EN',
      'METHOD:REQUEST',
      'BEGIN:VFREEBUSY',
      'UID:fb-1',
      'DTSTAMP:20260101T000000Z',
      'DTSTART:20260302T000000Z',
      'DTEND:20260303T000000Z',
      'ORGANIZER:mailto:alice@example.com',
      'ATTENDEE:mailto:bob@example.com',
      'ATTENDEE:mailto:nobody@remote.test',
      'END:VFREEBUSY',
      'END:VCALENDAR',
      '',
    ].join('\r\n')
    const res = await f.request('POST', `${ALICE}/outbox/`, {
      body: request,
      headers: { 'content-type': 'text/calendar' },
    })
    assert.equal(res.status, 200)
    const body = await res.text()
    assert.match(body, /2\.0;Success/)
    assert.match(body.replace(/&#13;/g, ''), /FREEBUSY;FBTYPE=BUSY:20260302T090000Z\/20260302T100000Z/)
    assert.match(body, /3\.7;Invalid calendar user/)
    const crowd = Array.from({ length: MAX_EVENT_ATTENDEES + 1 }, (_, i) => `ATTENDEE:mailto:r${i}@remote.test`)
    const crowded = await f.request('POST', `${ALICE}/outbox/`, {
      body: request.replace('END:VFREEBUSY', `${crowd.join('\r\n')}\r\nEND:VFREEBUSY`),
      headers: { 'content-type': 'text/calendar' },
    })
    assert.equal(crowded.status, 403)
    assert.match(await crowded.text(), /max-attendees-per-instance/)
    const notMine = await f.request('POST', `${ALICE}/outbox/`, {
      body: request.replace('ORGANIZER:mailto:alice', 'ORGANIZER:mailto:eve'),
      headers: { 'content-type': 'text/calendar' },
    })
    assert.equal(notMine.status, 403)
    assert.match(await notMine.text(), /organizer-allowed/)
    for (const [b, type, status] of [
      [request, 'text/plain', 415],
      [request.replace('METHOD:REQUEST', 'METHOD:REPLY'), 'text/calendar', 403],
      ['junk', 'text/calendar', 403],
      [request.replace('DTEND:20260303T000000Z', 'DTEND:20260301T000000Z'), 'text/calendar', 403],
    ] as const)
      assert.equal(
        (await f.request('POST', `${ALICE}/outbox/`, { body: b, headers: { 'content-type': type } })).status,
        status,
        b.slice(0, 40),
      )
    assert.equal(
      (await f.request('POST', `${ALICE}/default/`, { body: request, headers: { 'content-type': 'text/calendar' } }))
        .status,
      405,
    )
  })

  it('answers free-busy requests beyond the attendees’ index windows from their recurrences (RFC 6638 §5)', async () => {
    let now = Date.UTC(2026, 0, 1)
    const f = schedulingFixture({ now: () => now })
    const weekly = (uid: string, rule: string) =>
      meeting([], [])
        .replace('meeting-1', uid)
        .replace(/ORGANIZER[^\r]*\r\n/, '')
        .replace(/ATTENDEE[^\r]*\r\n/g, '')
        .replace('SUMMARY:Planning', `RRULE:${rule}`)
    assert.equal(
      (await f.request('PUT', `${BOB}/default/b.ics`, { user: 'bob', body: weekly('busy-1', 'FREQ=WEEKLY') })).status,
      201,
    )
    assert.equal(
      (await f.request('PUT', `${BOB}/default/daily.ics`, { user: 'bob', body: weekly('daily-1', 'FREQ=DAILY') }))
        .status,
      201,
    )
    now = Date.UTC(2031, 0, 1)
    const request = (start: string, end: string) =>
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//test//EN',
        'METHOD:REQUEST',
        'BEGIN:VFREEBUSY',
        'UID:fb-1',
        'DTSTAMP:20310101T000000Z',
        `DTSTART:${start}`,
        `DTEND:${end}`,
        'ORGANIZER:mailto:alice@example.com',
        'ATTENDEE:mailto:bob@example.com',
        'END:VFREEBUSY',
        'END:VCALENDAR',
        '',
      ].join('\r\n')
    const freebusyOf = async (start: string, end: string) => {
      const res = await f.request('POST', `${ALICE}/outbox/`, {
        body: request(start, end),
        headers: { 'content-type': 'text/calendar' },
      })
      assert.equal(res.status, 200)
      return [...unfold((await res.text()).replace(/&#13;/g, '')).matchAll(/^FREEBUSY[^:\n]*:(\S+)/gm)].map((m) => m[1])
    }
    // the weekly event of 2026 recurs on 2031-03-03, five years after the window bob's copy was indexed in
    assert.deepEqual(await freebusyOf('20310303T000000Z', '20310304T000000Z'), ['20310303T090000Z/20310303T100000Z'])
    // the daily one has more instances in thirty years than the free-busy expansion cap: busy for the whole range
    assert.deepEqual(await freebusyOf('20310303T000000Z', '20610303T000000Z'), ['20310303T000000Z/20610303T000000Z'])
  })

  it("leaves the event being scheduled out of everyone's busy time (Apple X-CALENDARSERVER-MASK-UID)", async () => {
    const f = schedulingFixture()
    // alice invites bob; bob's copy (and alice's) would otherwise show as a conflict with the meeting itself
    assert.equal(
      (await f.request('PUT', `${ALICE}/default/m.ics`, { body: meeting([], ['bob@example.com']) })).status,
      201,
    )
    await f.request('PUT', `${BOB}/default/other.ics`, {
      user: 'bob',
      body: meeting([], [])
        .replace('meeting-1', 'other-1')
        .replaceAll('T090000Z', 'T110000Z')
        .replaceAll('T100000Z', 'T120000Z')
        .replace(/ORGANIZER[^\r]*\r\n/, '')
        .replace(/ATTENDEE[^\r]*\r\n/g, ''),
    })
    // the shape iOS Calendar posts for its Invitees screen
    const request = (mask: string[]) =>
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Apple Inc.//iPhone OS 27.2.1//EN',
        'METHOD:REQUEST',
        'BEGIN:VFREEBUSY',
        'UID:7A1F3C0E-2D4B-4E9A-9C51-6B0E5D2F8A11',
        'DTSTAMP:20260301T120000Z',
        'DTSTART:20260302T000000Z',
        'DTEND:20260303T000000Z',
        'ORGANIZER;CN=Alice:mailto:alice@example.com',
        'ATTENDEE;CN=Alice:mailto:alice@example.com',
        'ATTENDEE:mailto:bob@example.com',
        ...mask,
        'END:VFREEBUSY',
        'END:VCALENDAR',
        '',
      ].join('\r\n')
    const busyOf = async (mask: string[]) => {
      const res = await f.request('POST', `${ALICE}/outbox/`, {
        body: request(mask),
        headers: { 'content-type': 'text/calendar' },
      })
      assert.equal(res.status, 200)
      const responses = unfold((await res.text()).replace(/&#13;/g, ''))
        .split('<cal:response>')
        .slice(1)
      return responses.map((r) => [...r.matchAll(/^FREEBUSY[^:\n]*:(\S+)/gm)].map((m) => m[1]).join(','))
    }
    const [aliceAll, bobAll] = await busyOf([])
    assert.match(aliceAll ?? '', /20260302T090000Z/)
    assert.match(bobAll ?? '', /20260302T090000Z/)
    const [alice, bob] = await busyOf(['X-CALENDARSERVER-MASK-UID:meeting-1'])
    assert.doesNotMatch(alice ?? '', /20260302T090000Z/)
    assert.doesNotMatch(bob ?? '', /20260302T090000Z/)
    assert.match(bob ?? '', /20260302T110000Z\/20260302T120000Z/)
  })

  it('serves the scheduling properties (RFC 6638 §2, §9)', async () => {
    const f = schedulingFixture()
    const p = props(
      await f.multistatus(
        'PROPFIND',
        '/dav/principals/acct-alice/',
        `<d:propfind ${NS}><d:prop><c:calendar-user-type/><c:schedule-inbox-URL/><c:schedule-outbox-URL/></d:prop></d:propfind>`,
        { depth: '0' },
      ),
    ).get('/dav/principals/acct-alice/')
    assert.equal(p?.get('{urn:ietf:params:xml:ns:caldav}calendar-user-type')?.el.children[0], 'INDIVIDUAL')
    const inbox = props(
      await f.multistatus(
        'PROPFIND',
        `${ALICE}/inbox/`,
        `<d:propfind ${NS}><d:prop><c:schedule-default-calendar-URL/></d:prop></d:propfind>`,
        { depth: '0' },
      ),
    ).get(`${ALICE}/inbox/`)
    assert.equal(
      text(inbox?.get('{urn:ietf:params:xml:ns:caldav}schedule-default-calendar-URL')?.el as never, '{DAV:}href'),
      `${ALICE}/default/`,
    )
    assert.ok(find)
  })
})

describe('the scheduler (iTIP and iMIP)', () => {
  const itip = (method: string, lines: readonly string[]) =>
    groupwareParser.parseItip(
      new TextEncoder().encode(
        [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'PRODID:-//x//EN',
          `METHOD:${method}`,
          'BEGIN:VEVENT',
          'DTSTAMP:20260101T000000Z',
          'DTSTART:20260302T090000Z',
          'DTEND:20260302T100000Z',
          ...lines,
          'END:VEVENT',
          'END:VCALENDAR',
          '',
        ].join('\r\n'),
      ),
      { window: { start: Date.UTC(2025, 0, 1), end: Date.UTC(2028, 0, 1) } },
    )
  const inbound = (
    f: ReturnType<typeof schedulingFixture>,
    method: string,
    lines: readonly string[],
    aligned = true,
    from = 'carol@remote.test',
  ) => ({
    account: 'acct-alice' as AccountId,
    recipient: 'alice@example.com',
    sender: { envelopeFrom: from, headerFrom: from, aligned },
    message: f.scheduler.message(itip(method, lines), `mailto:${from}`),
    stored: null,
  })
  const request = (seq = 0, extra: readonly string[] = []) => [
    'UID:ext-1',
    `SEQUENCE:${seq}`,
    'SUMMARY:External',
    'ORGANIZER:mailto:carol@remote.test',
    'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.com',
    ...extra,
  ]

  it('applies incoming iMIP per dav.ini [scheduling]: new invitations wait, updates apply, stale and spoofed ones do not', async () => {
    const f = schedulingFixture()
    const pending = await f.scheduler.receive(inbound(f, 'REQUEST', request()))
    assert.equal(pending.outcome, 'pending')
    assert.equal(await copyOf(f, 'acct-alice', 'ext-1'), null)
    const all = schedulingFixture({ config: { scheduling: { inbound: 'all' } } })
    assert.equal((await all.scheduler.receive(inbound(all, 'REQUEST', request()))).outcome, 'applied')
    assert.ok(await copyOf(all, 'acct-alice', 'ext-1'))
    const update = await all.scheduler.receive(inbound(all, 'REQUEST', request(1, ['LOCATION:Moved'])))
    assert.equal(update.outcome, 'applied')
    assert.match((await copyOf(all, 'acct-alice', 'ext-1'))?.text ?? '', /LOCATION:Moved/)
    assert.deepEqual(await all.scheduler.receive(inbound(all, 'REQUEST', request(0))), {
      outcome: 'ignored',
      reason: 'stale',
    })
    assert.deepEqual(await all.scheduler.receive(inbound(all, 'REQUEST', request(2), false)), {
      outcome: 'ignored',
      reason: 'not-aligned',
    })
    const spoof = inbound(
      all,
      'REQUEST',
      request(2).map((l) => l.replace('ORGANIZER:mailto:carol', 'ORGANIZER:mailto:mallory')),
      true,
      'mallory@remote.test',
    )
    assert.deepEqual(await all.scheduler.receive(spoof), { outcome: 'ignored', reason: 'not-participant' })
    assert.equal((await all.scheduler.receive(inbound(all, 'CANCEL', request(3)))).outcome, 'applied')
    assert.match((await copyOf(all, 'acct-alice', 'ext-1'))?.text ?? '', /STATUS:CANCELLED/)
    assert.deepEqual(
      await all.scheduler.receive(inbound(all, 'CANCEL', ['UID:nothing', 'ORGANIZER:mailto:carol@remote.test'])),
      { outcome: 'ignored', reason: 'no-match' },
    )
    assert.deepEqual(await all.scheduler.receive(inbound(all, 'REFRESH', request())), {
      outcome: 'ignored',
      reason: 'unsupported-method',
    })
    const off = schedulingFixture({ config: { scheduling: { inbound: 'off' } } })
    assert.deepEqual(await off.scheduler.receive(inbound(off, 'REQUEST', request())), {
      outcome: 'ignored',
      reason: 'disabled',
    })
  })

  it("applies an external attendee's REPLY to the organizer's copy", async () => {
    const f = schedulingFixture()
    await f.request('PUT', `${ALICE}/default/m.ics`, { body: meeting() })
    const reply = [
      'UID:meeting-1',
      'SEQUENCE:0',
      'ORGANIZER:mailto:alice@example.com',
      'ATTENDEE;PARTSTAT=TENTATIVE:mailto:carol@remote.test',
    ]
    const r = await f.scheduler.receive(inbound(f, 'REPLY', reply))
    assert.equal(r.outcome, 'applied')
    assert.equal(partstatOf((await copyOf(f, 'acct-alice'))?.ical as JCal, 'carol@remote.test'), 'TENTATIVE')
    const stranger = reply.map((l) => l.replace('carol@remote.test', 'zed@remote.test'))
    assert.deepEqual(await f.scheduler.receive(inbound(f, 'REPLY', stranger, true, 'zed@remote.test')), {
      outcome: 'ignored',
      reason: 'not-participant',
    })
    assert.deepEqual(
      await f.scheduler.receive(
        inbound(
          f,
          'REPLY',
          reply.map((l) => l.replace('meeting-1', 'other')),
        ),
      ),
      { outcome: 'ignored', reason: 'no-match' },
    )
  })

  it('signs iMIP mail with the From domain DKIM keys, and reports what it cannot send', async () => {
    const { privateKey } = generateKeyPairSync('ed25519')
    const key = dkimKey('example.com', 'sel', privateKey.export({ type: 'pkcs8', format: 'pem' }) as string)
    const f = schedulingFixture({ dkim: memoryKeyStore([key]) })
    await f.request('PUT', `${ALICE}/default/m.ics`, { body: meeting([], ['carol@remote.test', 'nobody']) })
    const [item] = (await f.queue.list({}, { limit: 5 })).items
    assert.match(new TextDecoder().decode(await bodyOf(f, item?.id as never)), /^DKIM-Signature:.*d=example\.com/)
    const stored = await (await f.request('GET', `${ALICE}/default/m.ics`)).text().then(unfold)
    assert.match(stored, /SCHEDULE-STATUS=3\.7[;:].*nobody/)
    const noImip = schedulingFixture({ config: { scheduling: { imip: false } } })
    await noImip.request('PUT', `${ALICE}/default/m.ics`, { body: meeting([], ['carol@remote.test']) })
    assert.match(
      await (await noImip.request('GET', `${ALICE}/default/m.ics`)).text().then(unfold),
      /SCHEDULE-STATUS=5\.3/,
    )
  })
})

describe('scheduling as a delegate', () => {
  const delegate = async (f: ReturnType<typeof schedulingFixture>, calendar: string | null) => {
    const sharing = f.world.sharing
    const alice = await sharing.actor('p-alice' as PrincipalId)
    await sharing.setAccountShare(alice, 'acct-alice' as AccountId, {
      grantee: 'p-bob' as PrincipalId,
      rights: calendar === null ? {} : { calendar },
      send: null,
    })
    return alice
  }
  const mailOf = async (f: ReturnType<typeof schedulingFixture>, n = 0) => {
    const items = (await f.queue.list({}, { limit: 10 })).items
    const mail = new TextDecoder().decode(await bodyOf(f, items[n]?.id as never))
    const ical = Buffer.from(
      /method=\w+\r\nContent-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)\r\n--/.exec(mail)?.[1] ?? '',
      'base64',
    )
    return { mail, ical: unfold(ical.toString()) }
  }

  it('invites and cancels for the owner: From the owner, Sender and SENT-BY the delegate', async () => {
    const f = schedulingFixture()
    await delegate(f, 'lrswite012')
    const put = await f.request('PUT', `${ALICE}/default/m.ics`, {
      user: 'bob',
      body: meeting([], ['carol@remote.test']),
      headers: { 'content-type': 'text/calendar' },
    })
    assert.equal(put.status, 201)
    const { mail, ical } = await mailOf(f)
    assert.match(mail, /^From: <alice@example\.com>\r\nSender: <bob@example\.com>/m)
    assert.match(ical, /ORGANIZER;[^\r\n]*SENT-BY="?mailto:bob@example\.com/)
    assert.match(ical, /METHOD:REQUEST/)
    assert.equal((await f.request('DELETE', `${ALICE}/default/m.ics`, { user: 'bob' })).status, 204)
    const cancel = await mailOf(f, 1)
    assert.match(cancel.ical, /METHOD:CANCEL/)
    assert.match(cancel.ical, /SENT-BY/)
  })

  it('answers an invitation for the owner with ATTENDEE;SENT-BY', async () => {
    const f = schedulingFixture()
    const invitation = (partstat: string) =>
      meeting()
        .replace('ORGANIZER;CN=Alice:mailto:alice@example.com', 'ORGANIZER:mailto:carol@remote.test')
        .replace(
          'ATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@example.com',
          `ATTENDEE;PARTSTAT=${partstat}:mailto:alice@example.com`,
        )
    assert.equal(
      (
        await f.request('PUT', `${ALICE}/default/i.ics`, {
          body: invitation('NEEDS-ACTION'),
          headers: { 'content-type': 'text/calendar' },
        })
      ).status,
      201,
    )
    const before = (await f.queue.list({}, { limit: 10 })).items.length
    await delegate(f, 'lrswite012')
    const put = await f.request('PUT', `${ALICE}/default/i.ics`, {
      user: 'bob',
      body: invitation('ACCEPTED'),
      headers: { 'content-type': 'text/calendar' },
    })
    assert.equal(put.status, 204)
    const { mail, ical } = await mailOf(f, before)
    assert.match(mail, /Sender: <bob@example\.com>/)
    assert.match(ical, /METHOD:REPLY/)
    assert.match(ical, /ATTENDEE;[^\r\n]*SENT-BY="?mailto:bob@example\.com[^\r\n]*mailto:alice@example\.com/)
  })

  it('refuses to schedule for the owner without the calendar template (403 on the outbox), and writes nothing', async () => {
    const f = schedulingFixture()
    const alice = await delegate(f, null)
    const view = await f.world.sharing.openGroupware(alice, 'acct-alice' as AccountId)
    const cal = await view.collectionByName('calendar', 'default')
    await view.setAcl(
      cal?.id as never,
      { identifier: 'p-bob', rights: 'lrswite' },
      { via: 'admin', session: null, principal: null },
    )
    const put = await f.request('PUT', `${ALICE}/default/m.ics`, {
      user: 'bob',
      body: meeting([], ['carol@remote.test']),
      headers: { 'content-type': 'text/calendar' },
    })
    assert.equal(put.status, 403)
    assert.match(await put.text(), /acct-alice\/outbox\/.*schedule-send-invite/)
    assert.equal((await f.request('GET', `${ALICE}/default/m.ics`)).status, 404)
    // an event without attendees schedules nothing: the collection right is enough
    const plain = meeting([], [])
      .replace(/ATTENDEE[^\r\n]*\r\n/g, '')
      .replace(/ORGANIZER[^\r\n]*\r\n/, '')
    assert.equal(
      (
        await f.request('PUT', `${ALICE}/default/p.ics`, {
          user: 'bob',
          body: plain,
          headers: { 'content-type': 'text/calendar' },
        })
      ).status,
      201,
    )
  })
})
