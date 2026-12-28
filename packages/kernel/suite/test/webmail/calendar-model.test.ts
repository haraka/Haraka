import assert from 'node:assert/strict'
import { after, before, describe, it, test } from 'node:test'
import { bounded } from '@haraka/testing'
import { newForm, formOf } from '../../src/webmail/cal/event-form.ts'
import { localMs as L, toLocal, toDate } from '../../src/webmail/cal/time.ts'
import type { CalendarEvent } from '../../src/webmail/cal/types.ts'
import { hasOthers, inviteState, myParticipant, statusWords } from '../../src/webmail/cal/rsvp.ts'
import { CalendarModel, scopesFor, seriesPatch } from '../../src/webmail/state/calendar.ts'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import { BOB, type GroupwareServer, startGroupware, USER } from './support/groupware-server.ts'

const NY = 'America/New_York'
const BERLIN = 'Europe/Berlin'

describe('CalendarModel against the real server (JMAP Calendars on the groupware store)', () => {
  let server: GroupwareServer
  let client: JmapClient
  let m: CalendarModel
  const notes: string[] = []
  before(async () => {
    server = await startGroupware()
    client = await server.client()
    m = new CalendarModel(client, {
      zone: BERLIN,
      firstDay: 1,
      now: () => Date.parse('2026-12-02T10:00:00Z'),
      notify: (msg) => notes.push(msg),
    })
  })
  after(() => server?.close())

  const titles = () =>
    m.state.occurrences
      .toSorted((a, b) => a.start - b.start)
      .map((o) => `${toLocal(o.start).slice(0, 16)} ${o.event.title}`)
  const find = (date: string) => {
    const o = m.state.occurrences.find((x) => toDate(x.start) === date)
    assert.ok(o, `an occurrence on ${date}`)
    return o
  }
  const weekly = (title: string, extra: Partial<ReturnType<typeof newForm>> = {}) => {
    const f = newForm(L('2026-12-01T09:00'), { calendarId: m.defaultCalendar()?.id ?? '', zone: NY })
    return { ...f, title, repeat: { ...f.repeat, preset: 'weekly' as const }, ...extra }
  }

  it('starts: calendars, the week around today, in the display zone', async () => {
    assert.equal(m.available, true)
    assert.equal(toDate(m.today()), '2026-12-02')
    await m.start()
    await m.start()
    assert.equal(m.state.status, 'ready')
    assert.equal(m.defaultCalendar()?.isDefault, true)
    assert.deepEqual(m.state.occurrences, [])
  })

  let series: string
  it('creates a weekly series and shows each occurrence where the server puts it', async () => {
    series = await m.create(weekly('Standup', { alerts: [15], location: 'Room 1' }))
    await m.setView('month', L('2026-12-02'))
    // 09:00 in New York is 15:00 in Berlin
    assert.deepEqual(titles(), [
      '2026-12-01T15:00 Standup',
      '2026-12-08T15:00 Standup',
      '2026-12-15T15:00 Standup',
      '2026-12-22T15:00 Standup',
      '2026-12-29T15:00 Standup',
    ])
    const first = find('2026-12-01')
    assert.equal(first.baseId, series)
    assert.equal(first.recurring, true)
    const full = await m.event(series)
    assert.equal(full.timeZone, NY)
    assert.deepEqual(Object.keys(full.alerts ?? {}), ['m15'])
  })

  it('moves one occurrence (this event): an override on the series', async () => {
    await m.move(find('2026-12-08'), L('2026-12-08T16:00'), 'this')
    const base = await m.event(series)
    assert.deepEqual(base.recurrenceOverrides, { '2026-12-08T09:00:00': { start: '2026-12-08T10:00:00' } })
    assert.ok(titles().includes('2026-12-08T16:00 Standup'))
    assert.ok(titles().includes('2026-12-15T15:00 Standup'))
  })

  it('changes this and the following occurrences: the series is split (draft-35 §5.6.1)', async () => {
    const occ = find('2026-12-15')
    const form = formOf(await m.event(occ.id), NY)
    assert.deepEqual(scopesFor({ title: 'x' }), ['this', 'following', 'all'])
    await m.save(occ, { ...form, title: 'Retro' }, 'following')
    assert.deepEqual(titles(), [
      '2026-12-01T15:00 Standup',
      '2026-12-08T16:00 Standup',
      '2026-12-15T15:00 Retro',
      '2026-12-22T15:00 Retro',
      '2026-12-29T15:00 Retro',
    ])
    const base = await m.event(series)
    assert.equal(base.recurrenceRule?.until, '2026-12-15T08:59:59')
    const next = await m.event(find('2026-12-22').baseId)
    assert.notEqual(next.id, series)
    assert.equal(next.start, '2026-12-15T09:00:00')
    assert.deepEqual(next.relatedTo?.[String(base.uid)]?.relation, { first: true })
    assert.deepEqual(base.relatedTo?.[String(next.uid)]?.relation, { next: true })
    assert.equal(next.locations?.l1?.name ?? Object.values(next.locations ?? {})[0]?.name, 'Room 1')
  })

  it('moves a whole series from one occurrence (all events)', async () => {
    const occ = find('2026-12-22')
    await m.move(occ, L('2026-12-22T17:00'), 'all')
    const moved = await m.event(occ.baseId)
    assert.equal(moved.start, '2026-12-15T11:00:00')
    assert.deepEqual(titles().slice(2), ['2026-12-15T17:00 Retro', '2026-12-22T17:00 Retro', '2026-12-29T17:00 Retro'])
    // the first occurrence of a series: "following" is the whole series
    await m.resize(find('2026-12-15'), L('2026-12-15T19:00'), 'following')
    assert.equal((await m.event(occ.baseId)).duration, 'PT2H')
  })

  it('deletes one occurrence, the rest of a series, and a whole series', async () => {
    await m.remove(find('2026-12-29'), 'this')
    assert.equal(titles().length, 4)
    const retro = find('2026-12-15').baseId
    const ex = await m.event(retro)
    assert.deepEqual(ex.recurrenceOverrides, { '2026-12-29T11:00:00': { excluded: true } })
    await m.remove(find('2026-12-08'), 'following')
    assert.deepEqual(titles(), ['2026-12-01T15:00 Standup', '2026-12-15T17:00 Retro', '2026-12-22T17:00 Retro'])
    assert.equal((await m.event(series)).recurrenceOverrides ?? null, null)
    await m.remove(find('2026-12-22'), 'all')
    await m.remove(find('2026-12-01'), 'following')
    assert.deepEqual(titles(), [])
  })

  it('splits a series that ends after a count: the new part gets the rest of the count', async () => {
    const f = newForm(L('2026-12-01T08:00'), { calendarId: m.defaultCalendar()?.id ?? '', zone: 'Etc/UTC' })
    const id = await m.create({
      ...f,
      title: 'Daily',
      repeat: { ...f.repeat, preset: 'daily', ends: 'count', count: 5 },
    })
    assert.equal(titles().length, 5)
    await m.save(
      find('2026-12-03'),
      { ...formOf(await m.event(find('2026-12-03').id), 'Etc/UTC'), title: 'Daily 2' },
      'following',
    )
    const rest = await m.event(find('2026-12-04').baseId)
    assert.equal(rest.recurrenceRule?.count, 3)
    assert.equal((await m.event(id)).recurrenceRule?.until, '2026-12-03T07:59:59')
    assert.deepEqual(titles(), [
      '2026-12-01T09:00 Daily',
      '2026-12-02T09:00 Daily',
      '2026-12-03T09:00 Daily 2',
      '2026-12-04T09:00 Daily 2',
      '2026-12-05T09:00 Daily 2',
    ])
    await m.remove(find('2026-12-01'), 'all')
    await m.remove(find('2026-12-03'), 'all')
  })

  it('edits, moves, resizes and deletes a single event; a series cannot take a per-occurrence calendar', async () => {
    const f = newForm(L('2026-12-10T12:00'), { calendarId: m.defaultCalendar()?.id ?? '', zone: BERLIN })
    const id = await m.create({ ...f, title: 'Lunch' })
    let occ = find('2026-12-10')
    assert.equal(occ.recurring, false)
    await m.save(occ, { ...formOf(await m.event(id), BERLIN), title: 'Long lunch', description: 'pasta' }, 'this')
    await m.save(find('2026-12-10'), formOf(await m.event(id), BERLIN))
    occ = find('2026-12-10')
    assert.equal(occ.event.title, 'Long lunch')
    await m.move(occ, L('2026-12-11T13:00'))
    occ = find('2026-12-11')
    await m.resize(occ, L('2026-12-11T15:30'))
    const e = await m.event(id)
    assert.deepEqual([e.start, e.duration, e.timeZone], ['2026-12-11T13:00:00', 'PT2H30M', BERLIN])
    assert.deepEqual(scopesFor({ calendarIds: {} }), ['following', 'all'])
    await m.remove(find('2026-12-11'))
    assert.deepEqual(titles(), [])
    await assert.rejects(m.event(id), { type: 'notFound' })
    await assert.rejects(m.save(occ, formOf(e, BERLIN)), { type: 'notFound' })
    await assert.rejects(m.change({ ...occ, recurring: true, baseId: 'nope' }, { title: 'x' }, 'all'), {
      type: 'notFound',
    })
    await assert.rejects(m.remove({ ...occ, recurring: true, baseId: 'nope', id: 'nope' }, 'following'), {
      type: 'notFound',
    })
  })

  it('the week starts on the chosen day', async () => {
    const { view, anchor } = m.state
    await m.setView('week', L('2026-12-02'))
    await m.setFirstDay(0)
    assert.equal(m.firstDay, 0)
    await m.setFirstDay(1)
    await m.setView(view, anchor)
  })

  it('upcoming events with a person: the next ones with them as a participant', async () => {
    const f = newForm(L('2026-12-20T10:00'), { calendarId: m.defaultCalendar()?.id ?? '', zone: BERLIN })
    const id = await m.create({ ...f, title: 'Catch-up', participants: 'Zoe <zoe@x.test>' }, false)
    const other = await m.create({ ...f, title: 'Alone' }, false)
    assert.deepEqual(
      (await m.upcomingWith(['zoe@x.test'])).map((o) => o.event.title),
      ['Catch-up'],
    )
    assert.deepEqual(await m.upcomingWith(['nobody@x.test']), [])
    assert.deepEqual(await m.upcomingWith([]), [])
    for (const o of await m.search('catch-up')) await m.remove(o)
    for (const o of await m.search('alone')) await m.remove(o)
    assert.ok(id && other)
  })

  it('searches events by text, earliest first; nothing matches nothing', async () => {
    const f = newForm(L('2027-01-20T10:00'), { calendarId: m.defaultCalendar()?.id ?? '', zone: BERLIN })
    const later = await m.create({ ...f, title: 'Dentist again' })
    const first = await m.create({ ...f, title: 'Dentist', startDate: '2027-01-05', endDate: '2027-01-05' })
    const found = await m.search('dentist')
    assert.deepEqual(
      found.map((o) => [o.event.title, toDate(o.start)]),
      [
        ['Dentist', '2027-01-05'],
        ['Dentist again', '2027-01-20'],
      ],
    )
    assert.deepEqual(await m.search('no-such-event-anywhere'), [])
    assert.deepEqual(
      found.map((o) => o.id),
      [first, later],
    )
    for (const o of found) await m.remove(o)
    assert.deepEqual(await m.search('dentist'), [])
  })

  it('creates, hides, recolours and deletes calendars', async () => {
    const id = await m.createCalendar('Work', '#3366cc')
    const f = newForm(L('2026-12-14T09:00'), { calendarId: id, zone: BERLIN })
    await m.create({ ...f, title: 'Work thing' })
    assert.deepEqual(
      m.visible().map((o) => o.event.title),
      ['Work thing'],
    )
    await m.updateCalendar(id, { isVisible: false, color: '#aa0000' })
    assert.deepEqual(m.visible(), [])
    assert.equal(m.state.calendars.find((c) => c.id === id)?.color, '#aa0000')
    await assert.rejects(m.updateCalendar(id, { color: 'not a colour!' }), { type: 'invalidProperties' })
    assert.equal(m.state.calendars.find((c) => c.id === id)?.color, '#aa0000')
    await assert.rejects(m.createCalendar('', '#000'), { type: 'invalidProperties' })
    await assert.rejects(m.destroyCalendar(m.defaultCalendar()?.id ?? ''), { type: 'forbidden' })
    await m.destroyCalendar(id)
    assert.equal(m.state.calendars.length, 1)
    assert.deepEqual(m.state.occurrences, [])
  })

  it('follows pushed changes another client made', async () => {
    const other = await server.client()
    const calendarId = m.defaultCalendar()?.id as string
    await other.call('CalendarEvent/set', {
      create: {
        x: {
          calendarIds: { [calendarId]: true },
          title: 'From elsewhere',
          start: '2026-12-16T10:00:00',
          duration: 'PT1H',
        },
      },
    })
    await m.applyChange({ '@type': 'StateChange', changed: { other: { CalendarEvent: 'g9' } } })
    assert.deepEqual(titles(), [])
    await m.applyChange({ '@type': 'StateChange', changed: { [client.accountId]: { Calendar: 'g9' } } })
    assert.deepEqual(titles(), ['2026-12-16T10:00 From elsewhere'])
    await m.remove(find('2026-12-16'))
  })

  it('adds an invitation (text/calendar) to the calendar, once', async () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//test//EN',
      'METHOD:REQUEST',
      'BEGIN:VEVENT',
      'UID:invite-1@x.test',
      'DTSTAMP:20261120T100000Z',
      'DTSTART;TZID=America/New_York:20261217T090000',
      'DURATION:PT1H',
      'SUMMARY:Planning',
      'ORGANIZER;CN=Bob:mailto:bob@x.test',
      'ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION:mailto:alice@cal.test',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n')
    const { blobId } = await client.upload(new Blob([ics], { type: 'text/calendar' }))
    const [parsed] = await m.parse(blobId)
    assert.ok(parsed)
    assert.equal(parsed.title, 'Planning')
    assert.equal(parsed.method, 'request')
    assert.equal(await m.findUid('invite-1@x.test'), null)
    // the mail view adds invitations before the calendar screen has loaded anything
    const bob = { from: 'bob@x.test', authenticated: true }
    const id = await new CalendarModel(client, { zone: BERLIN }).addParsed(parsed, bob)
    await m.load()
    assert.equal(await m.findUid('invite-1@x.test'), id)
    assert.deepEqual(titles(), ['2026-12-17T15:00 Planning'])
    assert.equal(await m.addParsed({ ...parsed, title: 'Planning (moved)' }, bob), id)
    assert.deepEqual(titles(), ['2026-12-17T15:00 Planning (moved)'])
    // the same UID from anyone but its organizer is a separate event: the stored one is never overwritten
    const forged = await m.addParsed({ ...parsed, title: 'Planning (forged)' }, { ...bob, authenticated: false })
    assert.notEqual(forged, id)
    assert.deepEqual(titles().toSorted(), ['2026-12-17T15:00 Planning (forged)', '2026-12-17T15:00 Planning (moved)'])
    assert.notEqual((await m.event(forged)).uid, 'invite-1@x.test')
    await m.remove(m.state.occurrences.find((o) => o.id === forged) as (typeof m.state.occurrences)[number])
    const e = await m.event(id)
    assert.equal(e.isOrigin, false)
    assert.deepEqual(await m.parse('Gnonexistent'), [])
    await m.remove(find('2026-12-17'))
  })

  it('invites a local participant; they accept; the organizer sees it (RFC 6638 through JMAP)', async () => {
    const bobClient = await server.client(BOB)
    const bob = new CalendarModel(bobClient, { zone: BERLIN, firstDay: 1 })
    await bob.start()
    const f = newForm(L('2026-12-21T10:00'), { calendarId: m.defaultCalendar()?.id ?? '', zone: BERLIN })
    // without "send invitations" nothing reaches bob
    const quiet = await m.create({ ...f, title: 'Quiet', participants: 'bob@cal.test' }, false)
    const id = await m.create({ ...f, title: 'Review', participants: 'Bob <bob@cal.test>' })
    await bob.setView('week', L('2026-12-21'))
    assert.deepEqual(
      bob.state.occurrences.map((o) => o.event.title),
      ['Review'],
    )
    const copy = bob.state.occurrences[0] as (typeof bob.state.occurrences)[number]
    const mine = myParticipant(await bob.event(copy.id), await bob.identities())
    assert.equal(mine?.[1].participationStatus, 'needs-action')
    assert.equal((await bob.event(copy.id)).isOrigin, false)
    await bob.rsvp(copy.id, 'accepted')
    const organizer = await m.event(id)
    const bobs = Object.values(organizer.participants ?? {}).find((p) => p.calendarAddress === 'mailto:bob@cal.test')
    assert.equal(bobs?.participationStatus, 'accepted')
    assert.equal(statusWords(bobs?.participationStatus), 'Accepted')
    assert.equal(hasOthers(organizer, await m.identities()), true)
    const alone = await m.create({ ...f, title: 'Alone' })
    await assert.rejects(m.rsvp(alone, 'accepted'), { type: 'forbidden' })
    const byId = (x: string) => m.state.occurrences.find((o) => o.id === x) as (typeof m.state.occurrences)[number]
    await m.remove(byId(alone))
    // the organizer cancels: bob's copy is marked cancelled
    await m.remove(byId(id))
    await bob.load()
    assert.equal((await bob.event(copy.id)).status, 'cancelled')
    await bob.removeCancelled(copy.id)
    await m.remove(byId(quiet))
  })

  it('answers an invitation from a message: added to the calendar, then the reply goes out', async () => {
    const ics = (method: string, sequence: number) =>
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//test//EN',
        `METHOD:${method}`,
        'BEGIN:VEVENT',
        'UID:offsite@x.test',
        `SEQUENCE:${sequence}`,
        'DTSTAMP:20261120T100000Z',
        'DTSTART;TZID=Europe/Paris:20261222T090000',
        'DURATION:PT2H',
        'SUMMARY:Offsite',
        ...(method === 'CANCEL' ? ['STATUS:CANCELLED'] : []),
        'ORGANIZER;CN=Olga:mailto:olga@x.test',
        'ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION:mailto:alice@cal.test',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n')
    const parse = async (text: string) => {
      const { blobId } = await client.upload(new Blob([text], { type: 'text/calendar' }))
      return (await m.parse(blobId))[0] as CalendarEvent
    }
    const olga = { from: 'olga@x.test', authenticated: true }
    const request = await parse(ics('REQUEST', 0))
    assert.equal((await m.invitation(request, olga)).state, 'new')
    const id = await m.answer(request, 'tentative', olga)
    const stored = await m.event(id)
    assert.equal(myParticipant(stored, await m.identities())?.[1].participationStatus, 'tentative')
    assert.equal((await m.invitation(request, olga)).state, 'current')
    assert.equal(await m.answer(request, 'accepted', olga), id)
    const update = await parse(ics('REQUEST', 2))
    const cancel = await parse(ics('CANCEL', 3))
    // an update not from the organizer, or unauthenticated, is a new invitation beside the stored event; a cancel is no cancel
    for (const sender of [
      { ...olga, authenticated: false },
      { from: 'mallory@x.test', authenticated: true },
    ]) {
      assert.deepEqual(await m.invitation(update, sender), { stored: null, state: 'new' })
      assert.deepEqual(await m.invitation(cancel, sender), { stored: null, state: 'unverified' })
    }
    const copy = await m.answer(update, 'declined', { from: 'mallory@x.test', authenticated: true })
    assert.notEqual(copy, id)
    assert.equal(myParticipant(await m.event(id), await m.identities())?.[1].participationStatus, 'accepted')
    const mallory = { from: 'mallory@x.test', authenticated: true }
    assert.equal((await m.invitation(update, mallory)).stored?.id, copy)
    assert.equal((await m.invitation(update, mallory)).state, 'current')
    assert.equal(await m.answer(update, 'accepted', mallory), copy)
    assert.equal(myParticipant(await m.event(copy), await m.identities())?.[1].participationStatus, 'accepted')
    await m.removeCancelled(copy)
    assert.equal((await m.invitation(update, olga)).state, 'updated')
    assert.equal(await m.answer(update, 'declined', olga), id)
    assert.equal(myParticipant(await m.event(id), await m.identities())?.[1].participationStatus, 'declined')
    assert.equal((await m.invitation(request, olga)).state, 'outdated')
    assert.equal((await m.invitation(cancel, olga)).state, 'cancelled')
    await m.removeCancelled(id)
    assert.equal((await m.invitation(request, olga)).stored, null)
    // with no stored copy a cancel counts only from the organizer it names
    assert.equal((await m.invitation(cancel, olga)).state, 'cancelled')
    assert.equal((await m.invitation(cancel, mallory)).state, 'unverified')
    assert.equal((await m.invitation(cancel, { ...olga, authenticated: false })).state, 'unverified')
  })

  it('turns a CalendarAlert into a notification and acknowledges it on dismiss (draft-35 §6)', async () => {
    const f = newForm(L('2026-12-18T09:00'), { calendarId: m.defaultCalendar()?.id ?? '', zone: NY })
    const id = await m.create({ ...f, title: 'Dentist', alerts: [10] })
    const fired = await m.alert({
      '@type': 'CalendarAlert',
      accountId: client.accountId,
      calendarEventId: id,
      uid: 'x',
      recurrenceId: null,
      alertId: 'm10',
    })
    assert.ok(fired)
    assert.deepEqual(
      [fired.title, toLocal(fired.start as number), fired.allDay],
      ['Dentist', '2026-12-18T15:00:00', false],
    )
    assert.equal(m.alertHash(fired), '#/calendar/day/2026-12-18')
    assert.equal(
      m.alertHash({ ...fired, alert: { ...fired.alert, accountId: 'other' } }),
      '#/account/other/calendar/day/2026-12-18',
    )
    const gone = await m.alert({ ...fired.alert, calendarEventId: 'gone' })
    assert.ok(gone)
    assert.deepEqual([gone.title, gone.start], ['(No title)', null])
    assert.equal(m.state.alerts.length, 2)
    await m.dismissAlert(fired.key)
    await m.dismissAlert(gone.key)
    await m.dismissAlert('none')
    assert.deepEqual(m.state.alerts, [])
    assert.ok((await m.event(id)).alerts?.m10?.acknowledged)
    assert.equal(notes.length, 1)
    await m.remove(find('2026-12-18'))
  })

  it('keeps no alert of a cancelled event or of one the user declined', async () => {
    const calendarId = m.defaultCalendar()?.id ?? ''
    const made = async (title: string, extra: Record<string, unknown>): Promise<string> => {
      const res = await client.call<{ created: Record<string, { id: string }> }>('CalendarEvent/set', {
        create: {
          e: {
            '@type': 'Event',
            calendarIds: { [calendarId]: true },
            title,
            start: '2026-12-19T09:00:00',
            timeZone: NY,
            duration: 'PT1H',
            alerts: { m10: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT10M' } } },
            ...extra,
          },
        },
        sendSchedulingMessages: false,
      })
      return (res.created.e as { id: string }).id
    }
    const alertOf = (calendarEventId: string) => ({
      '@type': 'CalendarAlert' as const,
      accountId: client.accountId,
      calendarEventId,
      uid: 'x',
      recurrenceId: null,
      alertId: 'm10',
    })
    const me = { '@type': 'Participant', calendarAddress: 'mailto:alice@cal.test', participationStatus: 'declined' }
    const declined = await made('Declined', { participants: { me } })
    const cancelled = await made('Cancelled', { status: 'cancelled' })
    const kept = await made('Kept', { participants: { me: { ...me, participationStatus: 'accepted' } } })
    assert.equal(await m.alert(alertOf(declined)), null)
    assert.equal(await m.alert(alertOf(cancelled)), null)
    assert.equal((await m.alert(alertOf(kept)))?.title, 'Kept')
    for (const key of m.state.alerts.map((a) => a.key)) await m.dismissAlert(key)
    await client.call('CalendarEvent/set', { destroy: [declined, cancelled, kept], sendSchedulingMessages: false })
  })

  it('receives CalendarAlert pushes on the event source', async () => {
    const calendarId = m.defaultCalendar()?.id as string
    // Frozen before the event exists, so the alert time is after wherever the server's watch starts
    const created = Math.ceil(server.clock.now() / 1000) * 1000
    server.clock.freeze(created)
    const due = created + 60_000
    const set = (await client.call('CalendarEvent/set', {
      create: {
        a: {
          calendarIds: { [calendarId]: true },
          title: 'Soon',
          start: toLocal(due + 60_000),
          timeZone: 'Etc/UTC',
          duration: 'PT1H',
          alerts: { soon: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT1M' } } },
        },
      },
    })) as { created: { a: { id: string } } }
    const eventId = set.created.a.id
    const ac = new AbortController()
    const got = new Promise<Record<string, unknown>>((resolve) => {
      client
        .push(() => {}, ac.signal, {
          onEvent: (event, data) => {
            if (event === 'calendarAlert') resolve(data as Record<string, unknown>)
          },
        })
        .catch(() => {})
    })
    // A watch that starts from here fires at once; one that already started fires on the change below
    server.clock.freeze(due)
    await client.call('CalendarEvent/set', { update: { [eventId]: { description: 'now due' } } })
    const data = await bounded(got, 'the calendarAlert push').finally(() => ac.abort())
    assert.deepEqual([data['@type'], data.calendarEventId, data.alertId], ['CalendarAlert', eventId, 'soon'])
    await client.call('CalendarEvent/set', { destroy: [eventId] })
  })

  it('lists the video call of an event with the event', async () => {
    const f = newForm(L('2026-12-14T12:00'), { calendarId: m.defaultCalendar()?.id ?? '', zone: BERLIN })
    const id = await m.create({ ...f, title: 'Call' })
    await client.call('CalendarEvent/set', {
      update: {
        [id]: { virtualLocations: { video: { '@type': 'VirtualLocation', uri: 'https://mail.example/book/a/h/t' } } },
      },
    })
    await m.load()
    assert.equal(find('2026-12-14').event.virtualLocations?.video?.uri, 'https://mail.example/book/a/h/t')
    await m.remove(find('2026-12-14'))
  })

  it('seriesPatch leaves a series without overrides alone', () => {
    const base = { id: 'b', calendarIds: {}, start: '2026-12-01T09:00:00' } as CalendarEvent
    assert.deepEqual(seriesPatch(base, { ...base, start: '2026-12-08T09:00:00' }, { start: '2026-12-08T10:00:00' }), {
      start: '2026-12-01T10:00:00',
    })
    assert.deepEqual(seriesPatch(base, base, { title: 'x' }), { title: 'x' })
  })
})

test('invitation states and participation words', () => {
  const e = { id: 'e', calendarIds: {}, start: '2026-12-01T09:00:00' } as CalendarEvent
  assert.equal(inviteState({ ...e, method: 'cancel' }, null), 'cancelled')
  assert.equal(inviteState({ ...e, status: 'cancelled' }, e), 'cancelled')
  assert.equal(inviteState({ ...e, sequence: 1 }, null), 'new')
  assert.equal(inviteState({ ...e, sequence: 1 }, e), 'updated')
  assert.equal(inviteState(e, { ...e, sequence: 1 }), 'outdated')
  assert.equal(inviteState(e, e), 'current')
  assert.equal(statusWords(undefined), 'Not answered yet')
  assert.equal(statusWords('tentative'), 'Maybe')
  assert.equal(statusWords('x-custom'), 'x-custom')
  const ids = [{ id: 'i', name: 'Me', calendarAddress: 'MAILTO:me@x.test' }]
  const ev = {
    participants: { a: { email: 'me@x.test' }, b: { calendarAddress: 'mailto:you@x.test' }, c: { name: 'No address' } },
  }
  assert.equal(myParticipant(ev, ids)?.[0], 'a')
  assert.equal(myParticipant({}, ids), null)
  assert.equal(hasOthers(ev, ids), true)
  assert.equal(hasOthers({ participants: { a: { email: 'me@x.test' } } }, ids), false)
})

describe('CalendarModel on a server with a small page of objects and a network that fails', () => {
  let server: GroupwareServer
  let offline = false
  let m: CalendarModel
  before(async () => {
    server = await startGroupware({ jmapIni: '[limits]\nmax_objects_in_get=2\n' })
    const auth = `Basic ${Buffer.from(`${USER.username}:${USER.password}`).toString('base64')}`
    const client = new JmapClient({
      sessionUrl: `${server.url}/.well-known/jmap`,
      headers: () => ({ authorization: auth }),
      fetch: (input, init) => (offline ? Promise.reject(new TypeError('Failed to fetch')) : fetch(input, init)),
    })
    await client.connect()
    m = new CalendarModel(client, { zone: BERLIN, firstDay: 1, now: () => Date.parse('2026-12-02T10:00:00Z') })
  })
  after(() => server?.close())

  it('tries the first load again after it failed', async () => {
    offline = true
    await assert.rejects(m.start())
    assert.equal(m.state.status, 'error')
    offline = false
    await m.start()
    assert.equal(m.state.status, 'ready')
  })

  it('reloads a view that failed to start when the connection comes back', async () => {
    const again = new CalendarModel(m.client, { zone: BERLIN, firstDay: 1 })
    offline = true
    await assert.rejects(again.start())
    offline = false
    await again.resync()
    assert.equal(again.state.status, 'ready')
  })

  it('finds every match of a search, not one page of them', async () => {
    const f = newForm(L('2027-02-01T10:00'), { calendarId: m.defaultCalendar()?.id ?? '', zone: BERLIN })
    for (let i = 0; i < 5; i++)
      await m.create({ ...f, title: `Standup ${i}`, startDate: `2027-02-0${i + 1}`, endDate: `2027-02-0${i + 1}` })
    const found = await m.search('standup')
    assert.equal(found.length, 5)
    assert.deepEqual(
      found.map((o) => toDate(o.start)),
      ['2027-02-01', '2027-02-02', '2027-02-03', '2027-02-04', '2027-02-05'],
    )
  })
})
