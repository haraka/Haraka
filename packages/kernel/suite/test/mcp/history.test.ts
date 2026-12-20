import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { principalFromDirectory } from '#jmap'
import type { AccountId } from 'haraka/core'
import { person, T1, CAST, type MatrixWorld, matrixWorld } from '../jmap/matrix/world.ts'
import { createLogger } from 'haraka/core'
import { createMcpServer } from '../../src/mcp/server.ts'
import { expandScopes } from '../../src/mcp/tools.ts'
import { mailTools } from '../../src/mcp/jmap/mail.ts'
import { calendarTools } from '../../src/mcp/jmap/pim.ts'
import type { Caller } from '../../src/mcp/tools.ts'
import { ALICE, call, caller, limited, message, type World, world } from './support.ts'

const DAY = 86_400_000
const principal = principalFromDirectory(ALICE) as NonNullable<ReturnType<typeof principalFromDirectory>>
const ago = (days: number) => Date.now() - days * DAY
/** The descriptions `tools/list` shows `who`, by tool name. */
async function descriptions(s: ReturnType<World['server']>, who: Caller) {
  const res = (await s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, who)) as unknown as {
    result: { tools: { name: string; description: string }[] }
  }
  return new Map(res.result.tools.map((t) => [t.name, t.description]))
}
const subjects = (r: Awaited<ReturnType<typeof call>>) =>
  (r.structuredContent.emails as { subject: string }[]).map((e) => e.subject).sort()
const MAIL = ['mail:read', 'mail:write', 'mail:send']

/** The tool's answer with `id` replaced, so an answer about an old id can be compared with one about an unknown id. */
const shape = (r: Awaited<ReturnType<typeof call>>, id: string) =>
  JSON.parse(JSON.stringify(r).replaceAll(id, '<id>')) as unknown

describe('mail tools with a history limit', () => {
  let w: World
  const ids: Record<string, { id: string; threadId: string }> = {}
  const everything = caller(MAIL)
  const last90 = limited(MAIL, 90)
  const server = () => w.server(mailTools(w.jmap))

  before(async () => {
    w = await world()
    const put = (subject: string, days: number, extra: Parameters<typeof message>[0] = {}, mailbox = 'INBOX') =>
      w.deliver(message({ subject, ...extra }), { date: ago(days), mailbox })
    await put('Old invoice', 120)
    await put('Recent invoice', 10)
    await put('Edge inside', 89)
    await put('Edge outside', 91)
    await put('Plan', 120, { id: 'plan@x', body: 'quoted history lives here' })
    await put('Re: Plan', 5, { refs: 'plan@x', body: 'in-window answer' })
    await put('Ancient', 200, { id: 'anc@x' })
    await put('Re: Ancient', 150, { refs: 'anc@x' })
    await w.deliver(message({ subject: 'Old draft', from: 'alice@example.com', to: 'bob@example.net' }), {
      date: ago(100),
      mailbox: 'Drafts',
      flags: ['\\Draft'],
    })
    const all = await call(server(), everything, 'mail_search', { limit: 100 })
    for (const e of all.structuredContent.emails as { id: string; threadId: string; subject: string }[])
      ids[e.subject] = e
  })
  after(() => w.close())

  const unknown = 'no-such-id'
  /** Every tool that takes an id answers about an old target exactly as about an unknown one. */
  const refuses = async (name: string, args: (id: string) => Record<string, unknown>, who = last90) => {
    const s = server()
    const old = await call(s, who, name, args(ids['Old invoice']?.id as string))
    const none = await call(s, who, name, args(unknown))
    assert.deepEqual(shape(old, ids['Old invoice']?.id as string), shape(none, unknown))
    return old
  }

  it('searches only the window and raises an earlier `after` to its start', async () => {
    const s = server()
    const open = await call(s, everything, 'mail_search', { text: 'invoice' })
    assert.deepEqual(subjects(open), ['Old invoice', 'Recent invoice'])
    assert.equal(open.structuredContent.historyLimit, undefined)
    for (const args of [{}, { after: '2000-01-01' }, { after: '2000-01-01', before: '2100-01-01' }]) {
      const r = await call(s, last90, 'mail_search', { text: 'invoice', ...args })
      assert.deepEqual(subjects(r), ['Recent invoice'], JSON.stringify(args))
      assert.equal(r.structuredContent.total, 1)
      assert.match(r.structuredContent.historyLimit, /last 90 days/)
    }
    const edge = await call(s, last90, 'mail_search', { text: 'edge' })
    assert.deepEqual(subjects(edge), ['Edge inside'])
    const later = await call(s, last90, 'mail_search', { after: new Date(ago(7)).toISOString() })
    assert.deepEqual(subjects(later), ['Re: Plan'])
    const before = await call(s, last90, 'mail_search', { before: new Date(ago(200)).toISOString() })
    assert.equal(before.structuredContent.total, 0)
    assert.equal(before.isError, false)
  })

  it('answers mail_get_email about an old message as about an unknown id', async () => {
    const old = await refuses('mail_get_email', (emailId) => ({ emailId }))
    assert.equal(old.isError, true)
    const recent = await call(server(), last90, 'mail_get_email', { emailId: ids['Recent invoice']?.id })
    assert.equal(recent.isError, false)
    assert.equal(recent.structuredContent.email.subject, 'Recent invoice')
    const open = await call(server(), everything, 'mail_get_email', { emailId: ids['Old invoice']?.id })
    assert.equal(open.structuredContent.email.subject, 'Old invoice')
  })

  it('trims a thread to its in-window emails, and hides a thread with none', async () => {
    const s = server()
    const planThread = ids.Plan?.threadId as string
    const trimmed = await call(s, last90, 'mail_get_thread', { threadId: planThread })
    assert.deepEqual(
      trimmed.structuredContent.emails.map((e: { subject: string }) => e.subject),
      ['Re: Plan'],
    )
    assert.match(trimmed.structuredContent.historyLimit, /last 90 days/)
    const byEmail = await call(s, last90, 'mail_get_thread', { emailId: ids['Re: Plan']?.id })
    assert.equal(byEmail.structuredContent.emails.length, 1)
    const open = await call(s, everything, 'mail_get_thread', { threadId: planThread })
    assert.equal(open.structuredContent.emails.length, 2)
    await refuses('mail_get_thread', (threadId) => ({ threadId }))
    const gone = await call(s, last90, 'mail_get_thread', { threadId: ids.Ancient?.threadId })
    const never = await call(s, last90, 'mail_get_thread', { threadId: unknown })
    assert.equal(gone.isError, true)
    assert.deepEqual(shape(gone, ids.Ancient?.threadId as string), shape(never, unknown))
    await refuses('mail_get_thread', (emailId) => ({ emailId }))
  })

  it('lists mailboxes without all-time counts', async () => {
    const s = server()
    const open = await call(s, everything, 'mail_list_mailboxes')
    const inbox = (r: typeof open) => r.structuredContent.mailboxes.find((m: { role: string }) => m.role === 'inbox')
    assert.ok(inbox(open).totalEmails >= 8)
    const r = await call(s, last90, 'mail_list_mailboxes')
    assert.equal(inbox(r).role, 'inbox')
    assert.deepEqual(
      r.structuredContent.mailboxes.filter((m: Record<string, unknown>) => 'totalEmails' in m || 'unreadEmails' in m),
      [],
    )
    assert.match(r.structuredContent.historyLimit, /last 90 days/)
  })

  it('refuses mail_update and mail_trash on an old message, as for an unknown id', async () => {
    const old = await refuses('mail_update', (id) => ({ emailIds: [id], read: true, flagged: true }))
    assert.deepEqual(Object.values(old.structuredContent.notUpdated), ['notFound'])
    await refuses('mail_trash', (id) => ({ emailIds: [id] }))
    const mixed = await call(server(), last90, 'mail_update', {
      emailIds: [ids['Old invoice']?.id, ids['Recent invoice']?.id],
      read: true,
    })
    assert.deepEqual(mixed.structuredContent.updated, [ids['Recent invoice']?.id])
    assert.deepEqual(Object.keys(mixed.structuredContent.notUpdated), [ids['Old invoice']?.id])
    const untouched = await call(server(), everything, 'mail_get_email', { emailId: ids['Old invoice']?.id })
    assert.equal(untouched.structuredContent.email.unread, true)
    assert.equal(untouched.structuredContent.email.flagged, false)
    const trashed = await call(server(), everything, 'mail_search', { mailbox: 'trash' })
    assert.equal(trashed.structuredContent.total, 0)
    const ok = await call(server(), last90, 'mail_trash', { emailIds: [ids['Edge inside']?.id] })
    assert.deepEqual(ok.structuredContent.updated, [ids['Edge inside']?.id])
  })

  it('refuses a draft that replies to, or replaces, something outside the window', async () => {
    await refuses('mail_save_draft', (inReplyTo) => ({ to: ['a@b.c'], body: 'x', inReplyTo }))
    const draftId = (
      await call(server(), everything, 'mail_search', { mailbox: 'drafts' })
    ).structuredContent.emails.find((e: { subject: string }) => e.subject === 'Old draft').id
    const replace = await call(server(), last90, 'mail_save_draft', { draftId, to: ['a@b.c'], body: 'x' })
    const missing = await call(server(), last90, 'mail_save_draft', { draftId: unknown, to: ['a@b.c'], body: 'x' })
    assert.equal(replace.isError, true)
    assert.deepEqual(shape(replace, draftId), shape(missing, unknown))
    const still = await call(server(), everything, 'mail_get_email', { emailId: draftId })
    assert.equal(still.structuredContent.email.subject, 'Old draft')
    const inside = await call(server(), last90, 'mail_save_draft', {
      to: ['a@b.c'],
      body: 'x',
      inReplyTo: ids['Re: Plan']?.id,
    })
    assert.equal(inside.isError, false, inside.content[0]?.text)
  })

  it('refuses mail_send of an old draft or as a reply to an old message', async () => {
    const queued = w.queue.items.length
    const draftId = (
      await call(server(), everything, 'mail_search', { mailbox: 'drafts' })
    ).structuredContent.emails.find((e: { subject: string }) => e.subject === 'Old draft').id
    const s = server()
    const sent = await call(s, last90, 'mail_send', { draftId })
    const missing = await call(s, last90, 'mail_send', { draftId: unknown })
    assert.equal(sent.isError, true)
    assert.deepEqual(shape(sent, draftId), shape(missing, unknown))
    await refuses('mail_send', (inReplyTo) => ({ to: ['a@b.c'], body: 'x', inReplyTo }))
    assert.equal(w.queue.items.length, queued)
    const ok = await call(s, last90, 'mail_send', { to: ['a@b.c'], body: 'x', inReplyTo: ids['Re: Plan']?.id })
    assert.equal(ok.isError, false, ok.content[0]?.text)
    assert.equal(w.queue.items.length, queued + 1)
    const open = await call(s, everything, 'mail_send', { draftId })
    assert.equal(open.isError, false, open.content[0]?.text)
  })

  it('names the limit in the descriptions of the tools it limits, for a limited caller only', async () => {
    const s = server()
    const limitedTools = await descriptions(s, last90)
    const open = await descriptions(s, everything)
    for (const name of [
      'mail_search',
      'mail_get_email',
      'mail_get_thread',
      'mail_list_mailboxes',
      'mail_update',
      'mail_trash',
      'mail_save_draft',
      'mail_send',
    ])
      assert.match(limitedTools.get(name) ?? '', /last 90 days/, name)
    assert.doesNotMatch(limitedTools.get('mail_list_accounts') ?? '', /90/)
    for (const [name, text] of open) assert.doesNotMatch(text, /90 days/, name)
    assert.ok((limitedTools.get('mail_search') ?? '').startsWith(open.get('mail_search') ?? 'x'))
  })
})

describe('calendar tools with a history limit', () => {
  let w: World
  const ev: Record<string, string> = {}
  const everything = caller(['calendar:read', 'calendar:write'])
  const last90 = limited(['calendar:read', 'calendar:write'], 90)
  const server = () => w.server(calendarTools(w.jmap))
  const local = (days: number) => new Date(ago(days)).toISOString().slice(0, 19)
  const titles = (r: Awaited<ReturnType<typeof call>>) =>
    (r.structuredContent.events as { title: string }[]).map((e) => e.title)
  const range = { after: local(380).slice(0, 10), before: local(-15).slice(0, 10) }

  before(async () => {
    w = await world()
    const cals = await call(server(), everything, 'calendar_list_calendars')
    const calendarId = cals.structuredContent.calendars[0].id
    const event = (title: string, startDays: number, duration: string, rule?: Record<string, unknown>) => ({
      calendarIds: { [calendarId]: true },
      title,
      start: local(startDays),
      timeZone: 'Etc/UTC',
      duration,
      ...(rule ? { recurrenceRule: { '@type': 'RecurrenceRule', ...rule } } : {}),
    })
    const created = await w.jmap.call(principal, {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars'],
      methodCalls: [
        [
          'CalendarEvent/set',
          {
            accountId: principal.accountId,
            create: {
              old: event('old-event', 100, 'PT1H'),
              recent: event('recent-event', 10, 'PT1H'),
              ongoing: event('ongoing-event', 1, 'P3D'),
              future: event('future-event', -10, 'PT1H'),
              straddle: event('straddle-event', 91, 'P2D'),
              live: event('live-series', 365, 'PT1H', { frequency: 'weekly' }),
              dead: event('dead-series', 300, 'PT1H', { frequency: 'daily', count: 3 }),
            },
          },
          's',
        ],
      ],
    })
    const made = ((created.methodResponses[0] as readonly unknown[])[1] as { created: Record<string, { id: string }> })
      .created
    for (const [k, v] of Object.entries(made)) ev[k] = v.id
    assert.equal(Object.keys(ev).length, 7)
  })
  after(() => w.close())

  const unknown = 'no-such-event'
  const refuses = async (name: string, args: (id: string) => Record<string, unknown>) => {
    const s = server()
    const old = await call(s, last90, name, args(ev.old as string))
    const none = await call(s, last90, name, args(unknown))
    assert.equal(old.isError, true)
    assert.deepEqual(shape(old, ev.old as string), shape(none, unknown))
  }

  it('hides events that ended before the window; future, ongoing and straddling events stay', async () => {
    const s = server()
    const open = await call(s, everything, 'calendar_list_events', { ...range, text: 'event' })
    assert.deepEqual(titles(open), ['old-event', 'straddle-event', 'recent-event', 'ongoing-event', 'future-event'])
    assert.equal(open.structuredContent.historyLimit, undefined)
    const r = await call(s, last90, 'calendar_list_events', { ...range, text: 'event' })
    assert.deepEqual(titles(r), ['straddle-event', 'recent-event', 'ongoing-event', 'future-event'])
    assert.equal(r.structuredContent.total, 4)
    assert.match(r.structuredContent.historyLimit, /90 days/)
    const onlyOld = await call(s, last90, 'calendar_list_events', {
      after: local(380).slice(0, 10),
      before: local(200).slice(0, 10),
    })
    assert.equal(onlyOld.isError, false, onlyOld.content[0]?.text)
    assert.equal(onlyOld.structuredContent.total, 0)
  })

  it('shows the occurrences of a series from the window on, and nothing of a series that ended before it', async () => {
    const s = server()
    const open = await call(s, everything, 'calendar_list_events', { ...range, text: 'live-series' })
    const r = await call(s, last90, 'calendar_list_events', { ...range, text: 'live-series' })
    const since = new Date(ago(90)).toISOString()
    assert.ok(
      r.structuredContent.events.length >= 12 &&
        r.structuredContent.events.length < open.structuredContent.events.length,
    )
    for (const e of r.structuredContent.events) assert.ok(e.utcEnd >= since.slice(0, 19), e.utcEnd)
    assert.equal(
      (await call(s, everything, 'calendar_list_events', { ...range, text: 'dead-series' })).structuredContent.total,
      3,
    )
    assert.equal(
      (await call(s, last90, 'calendar_list_events', { ...range, text: 'dead-series' })).structuredContent.total,
      0,
    )
  })

  it('leaves free/busy unchanged', async () => {
    const s = server()
    const args = { after: local(110).slice(0, 10), before: local(90).slice(0, 10) }
    const open = await call(s, everything, 'calendar_free_busy', args)
    assert.ok(open.structuredContent.busy.length > 0)
    assert.deepEqual((await call(s, last90, 'calendar_free_busy', args)).structuredContent, open.structuredContent)
  })

  it('refuses to change or delete an event it cannot see, as for an unknown id', async () => {
    await refuses('calendar_update_event', (eventId) => ({ eventId, title: 'x' }))
    await refuses('calendar_delete_event', (eventId) => ({ eventId }))
    const s = server()
    const still = await call(s, everything, 'calendar_list_events', { ...range, text: 'old-event' })
    assert.deepEqual(titles(still), ['old-event'])
    const dead = await call(s, last90, 'calendar_update_event', { eventId: ev.dead, title: 'x' })
    const none = await call(s, last90, 'calendar_update_event', { eventId: unknown, title: 'x' })
    assert.deepEqual(shape(dead, ev.dead as string), shape(none, unknown))
  })

  it('changes and deletes events it can see: recent, straddling, a live series and a later occurrence', async () => {
    const s = server()
    for (const key of ['recent', 'straddle', 'live', 'future']) {
      const r = await call(s, last90, 'calendar_update_event', { eventId: ev[key], title: `${key}-changed` })
      assert.equal(r.isError, false, `${key}: ${r.content[0]?.text}`)
    }
    const occurrences = (await call(s, everything, 'calendar_list_events', { ...range, text: '-changed' }))
      .structuredContent.events as { id: string; seriesId?: string; utcEnd: string }[]
    const series = occurrences.filter((e) => e.seriesId === ev.live)
    const since = new Date(ago(90)).toISOString().slice(0, 19)
    const past = series.find((e) => e.utcEnd < since) as { id: string }
    const next = series.find((e) => e.utcEnd >= since) as { id: string }
    assert.ok(past && next)
    const hidden = await call(s, last90, 'calendar_update_event', { eventId: past.id, title: 'x' })
    assert.match(hidden.content[0]?.text ?? '', /not updated: .*notFound/)
    assert.equal((await call(s, last90, 'calendar_update_event', { eventId: next.id, title: 'x' })).isError, false)
    assert.equal((await call(s, last90, 'calendar_delete_event', { eventId: next.id })).isError, false)
    assert.equal((await call(s, last90, 'calendar_delete_event', { eventId: ev.recent })).isError, false)
  })

  it('names the limit in the descriptions of the event tools', async () => {
    const s = server()
    const tools = await descriptions(s, last90)
    for (const name of ['calendar_list_events', 'calendar_update_event', 'calendar_delete_event'])
      assert.match(tools.get(name) ?? '', /90 days/, name)
    for (const name of ['calendar_free_busy', 'calendar_create_event', 'calendar_list_calendars'])
      assert.doesNotMatch(tools.get(name) ?? '', /90 days/, name)
  })
})

describe('a shared account gets the same window', () => {
  let w: MatrixWorld
  before(async () => {
    w = await matrixWorld()
  })
  after(() => w.close())

  it('shows a delegate only the shared mail inside their window', async () => {
    const owner = w.directory.add(person('hist-owner', T1))
    const account = owner.account as AccountId
    const actor = await w.sharing.actor(owner.id)
    const view = await w.sharing.openMail(actor, account)
    const created = await view.createMailbox('Shared', {}, { protocol: 'imap', session: null })
    const box = created.id
    try {
      for (const [subject, days] of [
        ['shared old', 120],
        ['shared new', 3],
      ] as const) {
        const writer = view.blobWriter()
        await writer.write(
          Buffer.from(`From: Carol <carol@t1.example>\r\nTo: ${owner.emails[0]}\r\nSubject: ${subject}\r\n\r\nhi\r\n`),
        )
        const blob = await writer.commit()
        await view.append(box, [{ blob, flags: [], internalDate: ago(days) }], { protocol: 'deliver', session: null })
      }
      await view.setAcl(box, { identifier: CAST.bob.id, rights: 'lr' })
    } finally {
      await view.close()
    }
    const s = createMcpServer({
      name: 'matrix',
      version: '0',
      tools: mailTools(w.jmap, { confirmSend: false }),
      scopes: expandScopes(['mail:read', 'mail:write']),
      log: createLogger({ sinks: [] }, { scope: 'boot' }),
      limits: { maxResults: 50, maxBodyChars: 2000 },
      callsPerMinute: 0,
    })
    const bob = { ...limited(['mail:read', 'mail:write'], 30, CAST.bob) }
    const all = await call(s, caller(['mail:read'], CAST.bob), 'mail_search', { account, mailbox: box as string })
    assert.deepEqual(subjects(all), ['shared new', 'shared old'])
    const r = await call(s, bob, 'mail_search', { account, mailbox: box as string })
    assert.deepEqual(subjects(r), ['shared new'])
    const old = all.structuredContent.emails.find((e: { subject: string }) => e.subject === 'shared old')
    const hidden = await call(s, bob, 'mail_get_email', { account, emailId: old.id })
    const unknown = await call(s, bob, 'mail_get_email', { account, emailId: 'nope' })
    assert.deepEqual(shape(hidden, old.id), shape(unknown, 'nope'))
  })
})
