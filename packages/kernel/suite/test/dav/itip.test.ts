import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, Logger } from 'haraka/core'
import {
  alignedFrom,
  applyCancel,
  applyReply,
  applyRequest,
  calAddress,
  calendarPart,
  cancelFor,
  imipMail,
  imipPlugin,
  inviteeCount,
  itipMessage,
  MAX_EXTERNAL_PER_HOUR,
  planChange,
  replyFor,
  uidOf,
  withScheduleStatus,
} from '#dav'
import { groupwareParser, type JCal, type JCalComponent, type JCalProperty } from '#groupware'
import { createMemoryKv } from 'haraka/ban'
import { FIXED_NOW, schedulingFixture } from './support.ts'

const NOW = '2026-01-01T00:00:00Z'
const TZ: JCalComponent = ['vtimezone', [['tzid', {}, 'text', 'X']], []]
const att = (address: string, params: Record<string, string | string[]> = {}): JCalProperty =>
  ['attendee', params, 'cal-address', address] as unknown as JCalProperty
const event = (props: JCalProperty[], subs: JCalComponent[] = []): JCalComponent => ['vevent', props, subs]
const cal = (...comps: JCalComponent[]): JCal => ['vcalendar', [['version', {}, 'text', '2.0']], comps]
const org = (address: string, params: Record<string, string> = {}): JCalProperty =>
  ['organizer', params, 'cal-address', address] as unknown as JCalProperty
const uid: JCalProperty = ['uid', {}, 'text', 'u1']
const rid = (v: string): JCalProperty => ['recurrence-id', {}, 'date-time', v]
const partstat = (ical: JCal, who: string) =>
  ical[2]
    .flatMap((c) => c[1])
    .filter((p) => p[0] === 'attendee' && calAddress(p[3]) === who)
    .map((p) => p[1].partstat)

describe('iTIP building (RFC 5546)', () => {
  it('normalises cal-addresses and reads array parameters', () => {
    assert.equal(calAddress(undefined), '')
    assert.equal(calAddress(' MAILTO:Bob@X.Test '), 'mailto:bob@x.test')
    assert.equal(calAddress('urn:uuid:ABC'), 'urn:uuid:abc')
    assert.equal(calAddress('mailto:Jürgen@BÜCHER.example'), 'mailto:jürgen@xn--bcher-kva.example')
    assert.equal(calAddress('mailto:bob@x'), 'mailto:bob@x')
    const array = cal(
      event([uid, org('mailto:a@x'), att('mailto:b@x', { partstat: ['ACCEPTED'], 'schedule-agent': ['client'] })]),
    )
    assert.deepEqual(planChange(null, array, ['mailto:a@x'], NOW).messages, [])
  })

  it('plans attendee replies only for the attendee whose state moved', () => {
    const base = (ps: string) => cal(event([uid, org('mailto:a@x'), att('mailto:b@x', { partstat: ps })]))
    assert.equal(planChange(null, base('ACCEPTED'), ['mailto:b@x'], NOW).messages[0]?.method, 'REPLY')
    assert.deepEqual(planChange(base('ACCEPTED'), base('ACCEPTED'), ['mailto:b@x'], NOW), {
      role: 'attendee',
      messages: [],
    })
    const client = cal(event([uid, org('mailto:a@x', { 'schedule-agent': 'CLIENT' }), att('mailto:b@x')]))
    assert.deepEqual(planChange(null, client, ['mailto:b@x'], NOW), { role: 'attendee', messages: [] })
    assert.deepEqual(planChange(null, base('ACCEPTED'), ['mailto:z@x'], NOW), { role: null, messages: [] })
    assert.deepEqual(planChange(null, cal(event([uid])), ['mailto:z@x'], NOW), { role: null, messages: [] })
    const forced = cal(
      event([uid, org('mailto:a@x'), att('mailto:b@x', { 'schedule-force-send': 'REPLY', rsvp: 'TRUE' })]),
    )
    assert.equal(planChange(base('NEEDS-ACTION'), forced, ['mailto:b@x'], NOW).messages[0]?.method, 'REPLY')
  })

  it('honours SCHEDULE-FORCE-SEND only for a changed participation or event', () => {
    const replying = (params: Record<string, string>) =>
      cal(event([uid, org('mailto:a@x'), att('mailto:b@x', { partstat: 'ACCEPTED', ...params })]))
    const force = { 'schedule-force-send': 'REPLY' }
    assert.deepEqual(planChange(replying({}), replying(force), ['mailto:b@x'], NOW).messages, [])
    assert.equal(
      planChange(replying({}), replying({ ...force, role: 'OPT-PARTICIPANT' }), ['mailto:b@x'], NOW).messages[0]
        ?.method,
      'REPLY',
    )
    const moved = cal(
      event([
        uid,
        ['summary', {}, 'text', 'moved'],
        org('mailto:a@x'),
        att('mailto:b@x', { partstat: 'ACCEPTED', ...force }),
      ]),
    )
    assert.equal(planChange(replying({}), moved, ['mailto:b@x'], NOW).messages[0]?.method, 'REPLY')
    const inviting = (params: Record<string, string>) =>
      cal(event([uid, org('mailto:a@x'), att('mailto:b@x', params), att('mailto:c@x')]))
    const request = { 'schedule-force-send': 'REQUEST' }
    assert.deepEqual(planChange(inviting({}), inviting(request), ['mailto:a@x'], NOW).messages, [])
    assert.deepEqual(
      planChange(inviting({}), inviting({ ...request, role: 'CHAIR' }), ['mailto:a@x'], NOW).messages.map((m) => [
        m.method,
        m.recipients,
      ]),
      [['REQUEST', ['mailto:b@x']]],
    )
    for (const params of [{ 'x-nonce': '1' }, { cn: 'Bob', language: 'en' }] as Record<string, string>[]) {
      assert.deepEqual(planChange(inviting({}), inviting({ ...request, ...params }), ['mailto:a@x'], NOW).messages, [])
      assert.deepEqual(planChange(replying({}), replying({ ...force, ...params }), ['mailto:b@x'], NOW).messages, [])
    }
    for (const changed of [{ rsvp: 'TRUE' }, { cutype: 'ROOM' }, { partstat: 'ACCEPTED' }] as Record<string, string>[])
      assert.equal(
        planChange(inviting({}), inviting({ ...request, ...changed }), ['mailto:a@x'], NOW).messages.length,
        1,
      )
    assert.deepEqual(
      planChange(inviting({}), inviting({ ...request, rsvp: 'false' }), ['mailto:a@x'], NOW).messages,
      [],
    )
    const client = inviting({ 'schedule-agent': 'CLIENT' })
    assert.equal(
      planChange(client, inviting({ ...request, 'schedule-agent': 'SERVER' }), ['mailto:a@x'], NOW).messages.length,
      1,
    )
  })

  it('counts invitees once across components, the organizer left out once, repeats within one counted', () => {
    const master = event([
      uid,
      org('mailto:a@x'),
      att('mailto:a@x'),
      att('mailto:b@x'),
      att('mailto:c@x', { 'schedule-agent': 'CLIENT' }),
    ])
    const override = event([uid, rid('2026-03-02T09:00:00Z'), org('mailto:a@x'), att('mailto:b@x'), att('mailto:d@x')])
    assert.equal(inviteeCount(cal(master, override)), 3)
    assert.equal(
      inviteeCount(
        cal(
          event([uid, org('mailto:a@x'), att('mailto:a@x'), att('mailto:A@x'), att('mailto:b@x'), att('mailto:b@x')]),
        ),
      ),
      3,
    )
  })

  it('invites an attendee whose SCHEDULE-AGENT changes from CLIENT to SERVER', () => {
    const with_ = (agent: Record<string, string>) =>
      cal(event([uid, org('mailto:a@x'), att('mailto:b@x', agent), att('mailto:c@x')]))
    assert.deepEqual(
      planChange(with_({ 'schedule-agent': 'CLIENT' }), with_({}), ['mailto:a@x'], NOW).messages.map((m) => [
        m.method,
        m.recipients,
      ]),
      [['REQUEST', ['mailto:b@x']]],
    )
  })

  it('cancels only attendees whose invitation went out (SCHEDULE-STATUS 1.x, 2.x or none)', () => {
    const status = (s: string | null): Record<string, string> => (s === null ? {} : { 'schedule-status': s })
    const invited = cal(
      event([
        uid,
        org('mailto:a@x'),
        att('mailto:sent@x', status('1.1')),
        att('mailto:local@x', status('2.0')),
        att('mailto:refused@x', status('5.3')),
        att('mailto:bad@x', status('3.7')),
        att('mailto:unknown@x', status(null)),
      ]),
    )
    const recipients = (plan: ReturnType<typeof planChange>) => plan.messages.flatMap((m) => m.recipients).sort()
    assert.deepEqual(recipients(planChange(invited, null, ['mailto:a@x'], NOW)), [
      'mailto:local@x',
      'mailto:sent@x',
      'mailto:unknown@x',
    ])
    const kept = cal(event([uid, org('mailto:a@x'), att('mailto:sent@x', status('1.1'))]))
    assert.deepEqual(recipients(planChange(invited, kept, ['mailto:a@x'], NOW)), ['mailto:local@x', 'mailto:unknown@x'])
  })

  it('builds CANCEL and REPLY bodies', () => {
    const overrideOnly = cal(TZ, event([uid, rid('2026-03-02T09:00:00Z'), org('mailto:a@x'), att('mailto:b@x')]))
    const cancel = cancelFor(overrideOnly, ['mailto:b@x'], NOW)
    assert.deepEqual(
      cancel[2].map((c) => c[0]),
      ['vtimezone', 'vevent'],
    )
    assert.ok(cancel[2][1]?.[1].some((p) => p[0] === 'status' && p[3] === 'CANCELLED'))
    const two = cal(
      event([uid, org('mailto:a@x'), att('mailto:b@x')]),
      event([uid, rid('2026-03-02T09:00:00Z'), org('mailto:a@x')]),
    )
    const reply = replyFor(two, 'mailto:b@x', NOW, 'DECLINED')
    assert.equal(reply[2].length, 1)
    assert.deepEqual(partstat(reply, 'mailto:b@x'), ['DECLINED'])
    assert.equal(uidOf(cal()), '')
  })

  it('records SCHEDULE-STATUS on attendees only, leaving other components alone', () => {
    const ical = cal(
      TZ,
      event([uid, org('mailto:a@x', { 'schedule-force-send': 'REQUEST' }), att('mailto:b@x'), att('mailto:c@x')]),
    )
    const out = withScheduleStatus(ical, new Map([['mailto:b@x', '1.2']]))
    assert.deepEqual(out[2][0], TZ)
    const props = out[2][1]?.[1] ?? []
    assert.equal(props.find((p) => p[0] === 'organizer')?.[1]['schedule-force-send'], undefined)
    assert.equal(props.find((p) => calAddress(p[3]) === 'mailto:b@x')?.[1]['schedule-status'], '1.2')
    assert.equal(props.find((p) => calAddress(p[3]) === 'mailto:c@x')?.[1]['schedule-status'], undefined)
  })
})

describe('iTIP applying (RFC 5546 §3.2)', () => {
  const copy = cal(
    TZ,
    event([uid, org('mailto:a@x'), att('mailto:b@x', { partstat: 'NEEDS-ACTION' })]),
    event([uid, rid('2026-03-09T09:00:00Z'), org('mailto:a@x'), att('mailto:b@x', { partstat: 'NEEDS-ACTION' })]),
    event([uid, rid('2026-03-16T09:00:00Z'), org('mailto:a@x')]),
  )

  it('applies a series REPLY to every component the attendee is in, and an instance REPLY to its override', () => {
    const series = applyReply(
      copy,
      cal(event([uid, att('mailto:b@x', { partstat: 'ACCEPTED' })])),
      'mailto:b@x',
    ) as JCal
    assert.deepEqual(partstat(series, 'mailto:b@x'), ['ACCEPTED', 'ACCEPTED'])
    const instance = applyReply(
      copy,
      cal(event([uid, rid('2026-03-09T09:00:00Z'), att('mailto:b@x')])),
      'mailto:b@x',
    ) as JCal
    assert.deepEqual(partstat(instance, 'mailto:b@x'), ['NEEDS-ACTION', 'NEEDS-ACTION'])
    assert.equal(instance[2][2]?.[1].find((p) => p[0] === 'attendee')?.[1]['schedule-status'], '2.0')
    assert.equal(applyReply(copy, cal(event([uid, att('mailto:z@x')])), 'mailto:z@x'), null)
  })

  it('keeps the attendee alarms and, at the same SEQUENCE, their PARTSTAT', () => {
    const alarm: JCalComponent = ['valarm', [['action', {}, 'text', 'DISPLAY']], []]
    const mine = cal(
      TZ,
      event([uid, ['sequence', {}, 'integer', 1], att('mailto:b@x', { partstat: 'ACCEPTED' })], [alarm]),
    )
    const request = (seq: number) =>
      cal(TZ, event([uid, ['sequence', {}, 'integer', seq], att('mailto:b@x', { partstat: 'NEEDS-ACTION' })]))
    const same = applyRequest(mine, request(1), 'mailto:b@x')
    assert.deepEqual(partstat(same, 'mailto:b@x'), ['ACCEPTED'])
    assert.equal(same[2][1]?.[2][0]?.[0], 'valarm')
    assert.deepEqual(partstat(applyRequest(mine, request(2), 'mailto:b@x'), 'mailto:b@x'), ['NEEDS-ACTION'])
    const fresh = applyRequest(null, cal(event([uid])), '')
    assert.equal(fresh[2].length, 1)
    assert.deepEqual(applyCancel(cal(TZ, event([uid, ['status', {}, 'text', 'CONFIRMED']])))[2][1]?.[1].at(-1), [
      'status',
      {},
      'text',
      'CANCELLED',
    ])
  })
})

describe('the scheduler edges', () => {
  const parse = (text: string) =>
    groupwareParser.parseItip(new TextEncoder().encode(text.split('\n').join('\r\n')), {
      window: { start: Date.UTC(2025, 0, 1), end: Date.UTC(2028, 0, 1) },
    })

  it('reads the sender, comment and instances of a message', () => {
    const m = itipMessage(
      parse(
        'BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:x\nMETHOD:REPLY\nBEGIN:VEVENT\nUID:u\nDTSTAMP:20260101T000000Z\nRECURRENCE-ID:20260302T090000Z\nCOMMENT:Sorry\nORGANIZER:mailto:a@x\nEND:VEVENT\nEND:VCALENDAR\n',
      ),
      'mailto:fallback@x',
    )
    assert.equal(m.from, 'mailto:fallback@x')
    assert.equal(m.comment, 'Sorry')
    assert.deepEqual(m.recurrenceIds, ['2026-03-02T09:00:00'])
    const bare = itipMessage(
      parse(
        'BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:x\nMETHOD:PUBLISH\nBEGIN:VEVENT\nUID:u\nDTSTAMP:20260101T000000Z\nEND:VEVENT\nEND:VCALENDAR\n',
      ),
      'mailto:z@x',
    )
    assert.equal(bare.organizer, '')
    assert.equal(bare.from, 'mailto:z@x')
    assert.equal(bare.comment, null)
  })

  it('writes RFC 2047 subjects for non-ASCII summaries and names unknown methods', () => {
    const mail = (method: string, summary: string) =>
      new TextDecoder().decode(
        imipMail({ from: 'a@x', to: 'b@y', method, summary, ical: new Uint8Array(), messageId: '<m@x>', date: 0 }),
      )
    assert.match(mail('REQUEST', 'Café'), /Subject: =\?UTF-8\?B\?/)
    assert.match(mail('PUBLISH', 'News'), /Subject: PUBLISH: News/)
    // RFC 5322 §3.3 numeric zone; GMT is obsolete (§4.3)
    const date = /^Date: (.*)\r$/m.exec(mail('PUBLISH', 'News'))?.[1] as string
    assert.match(date, /^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} [+-]\d{4}$/)
    assert.equal(Date.parse(date), 0)
  })

  it('refuses an address with a line break, and keeps a summary with one on its Subject line', () => {
    const mail = (o: { from?: string; to?: string; sender?: string; summary?: string }) =>
      new TextDecoder().decode(
        imipMail({
          from: 'a@x',
          to: 'b@y',
          method: 'REQUEST',
          summary: 's',
          ical: new Uint8Array(),
          messageId: '<m@x>',
          date: 0,
          ...o,
        }),
      )
    for (const bad of [{ to: 'b@y>\r\nBcc: <eve@evil.example' }, { from: 'a@x\n' }, { sender: 'd@x\0' }])
      assert.throws(
        () => mail(bad),
        (e: { code?: string }) => e.code === 'UNSAFE_VALUE',
        JSON.stringify(bad),
      )
    assert.match(mail({ summary: 'x\r\nBcc: eve@evil.example' }), /^Subject: Invitation: x Bcc: eve@evil\.example\r$/m)
    assert.match(mail({ summary: 'x\0y' }), /^Subject: Invitation: x y\r$/m)
  })

  it('runs the imip_send and imip_receive hooks, and reports failures per recipient', async () => {
    const decisions: Record<string, string | undefined> = { send: 'discard', receive: 'discard' }
    const observed: string[] = []
    const kernel = {
      transform: async (_h: string, _t: unknown, value: unknown) => ({
        value,
        decision: decisions.send ? { action: decisions.send } : undefined,
        decidedBy: null,
      }),
      decide: async () => ({
        decision: decisions.receive ? { action: decisions.receive } : undefined,
        decidedBy: null,
        findings: null,
      }),
      observe: (hook: string) => void observed.push(hook),
    }
    const f = schedulingFixture({ kernel: kernel as never })
    const meeting =
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:x\r\nBEGIN:VEVENT\r\nUID:k\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260302T090000Z\r\nORGANIZER:mailto:alice@example.com\r\nATTENDEE:mailto:carol@remote.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'
    await f.request('PUT', '/dav/calendars/acct-alice/default/k.ics', { body: meeting })
    assert.match(
      (await (await f.request('GET', '/dav/calendars/acct-alice/default/k.ics')).text()).replace(/\r\n /g, ''),
      /SCHEDULE-STATUS=5\.3/,
    )
    decisions.send = 'reject'
    await f.request('PUT', '/dav/calendars/acct-alice/default/k.ics', {
      body: meeting.replace('DTSTART:20260302T090000Z', 'DTSTART:20260303T090000Z'),
    })
    assert.match(
      (await (await f.request('GET', '/dav/calendars/acct-alice/default/k.ics')).text()).replace(/\r\n /g, ''),
      /SCHEDULE-STATUS=5\.1/,
    )
    const request = parse(
      'BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:x\nMETHOD:REQUEST\nBEGIN:VEVENT\nUID:in\nDTSTAMP:20260101T000000Z\nDTSTART:20260302T090000Z\nORGANIZER:mailto:carol@remote.test\nATTENDEE:mailto:alice@example.com\nEND:VEVENT\nEND:VCALENDAR\n',
    )
    const inbound = {
      account: 'acct-alice' as AccountId,
      recipient: 'alice@example.com',
      sender: { envelopeFrom: 'c', headerFrom: 'c', aligned: false },
      message: itipMessage(request, 'mailto:carol@remote.test'),
      stored: null,
    }
    assert.deepEqual(await f.scheduler.receive(inbound), { outcome: 'ignored', reason: 'policy' })
    decisions.receive = 'accept'
    assert.equal((await f.scheduler.receive(inbound)).outcome, 'applied')
    assert.ok(observed.includes('imip_received'))
  })

  it('answers a local recipient that is the sender itself, and one that cannot apply the message', async () => {
    const f = schedulingFixture()
    const reply = parse(
      'BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:x\nMETHOD:REPLY\nBEGIN:VEVENT\nUID:none\nDTSTAMP:20260101T000000Z\nORGANIZER:mailto:bob@example.com\nATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@example.com\nEND:VEVENT\nEND:VCALENDAR\n',
    )
    const out = {
      account: 'acct-alice' as AccountId,
      principal: null,
      from: 'alice@example.com',
      origin: { via: 'caldav' as const, session: null, principal: null },
      message: itipMessage(reply, 'mailto:alice@example.com'),
    }
    assert.deepEqual(await f.scheduler.send({ ...out, to: ['mailto:alice@example.com', 'mailto:bob@example.com'] }), [
      { calendarAddress: 'mailto:alice@example.com', status: '2.0' },
      { calendarAddress: 'mailto:bob@example.com', status: '5.1' },
    ])
    const many = Array.from({ length: MAX_EXTERNAL_PER_HOUR + 1 }, (_, i) => `mailto:r${i}@remote.test`)
    const limited = await f.scheduler.send({ ...out, to: many })
    assert.deepEqual(
      limited.map((r) => r.status).filter((s) => s !== '1.1'),
      ['5.3'],
    )
    assert.equal((await f.queue.list({}, { limit: 1000 })).items.length, MAX_EXTERNAL_PER_HOUR)
    // the count is the shared KV store's: another process, or this one restarted, sees it
    const kv = createMemoryKv({ now: () => FIXED_NOW, monotonic: () => 0 })
    const first = schedulingFixture({ kv })
    await first.scheduler.send({ ...out, to: many.slice(0, MAX_EXTERNAL_PER_HOUR) })
    const restarted = schedulingFixture({ kv })
    assert.deepEqual(await restarted.scheduler.send({ ...out, to: ['mailto:late@remote.test'] }), [
      { calendarAddress: 'mailto:late@remote.test', status: '5.3' },
    ])
    kv.close()
    const broken = schedulingFixture()
    ;(broken.queue as { enqueue: unknown }).enqueue = async () => {
      throw new Error('queue down')
    }
    assert.deepEqual(await broken.scheduler.send({ ...out, to: ['mailto:carol@remote.test'] }), [
      { calendarAddress: 'mailto:carol@remote.test', status: '5.1' },
    ])
    const wrong = await f.scheduler.receive({
      account: 'acct-bob' as AccountId,
      recipient: 'bob@example.com',
      sender: { envelopeFrom: 'a', headerFrom: 'a', aligned: true },
      message: { ...itipMessage(reply, 'mailto:alice@example.com'), method: 'REPLY', uid: 'none' },
      stored: null,
    })
    assert.deepEqual(wrong, { outcome: 'ignored', reason: 'no-match' })
    const failing = schedulingFixture()
    ;(failing.groupware as { open: unknown }).open = async () => {
      throw new Error('store away')
    }
    const res = await failing.scheduler.receive({
      account: 'acct-alice' as AccountId,
      recipient: 'x',
      sender: { envelopeFrom: 'a', headerFrom: 'a', aligned: true },
      message: itipMessage(reply, 'mailto:a@x'),
      stored: null,
    })
    assert.deepEqual(res, { outcome: 'ignored', reason: 'invalid' })
  })
})

describe('iMIP inbound', () => {
  const part = (type: string, subtype: string, params: Record<string, string>, children: unknown[] = []) =>
    ({ contentType: { type, subtype, params }, children }) as never

  const MX = ['mx.test']

  it('finds the iTIP part and reads the sender authentication', () => {
    const cal = part('text', 'calendar', { method: 'REPLY' })
    assert.equal(
      calendarPart(part('multipart', 'mixed', {}, [part('text', 'plain', {}), part('text', 'calendar', {}), cal])),
      cal,
    )
    assert.equal(calendarPart(part('text', 'plain', {})), null)
    assert.equal(
      alignedFrom('Authentication-Results: mx.test;\r\n\tdmarc=pass header.from=x.test\r\n', 'x.test', MX),
      true,
    )
    assert.equal(
      alignedFrom('Authentication-Results: mx.test; dkim=pass header.d=x.test; spf=fail\r\n', 'x.test', MX),
      true,
    )
    assert.equal(alignedFrom('Authentication-Results: mx.test; dkim=pass header.d=other.test\r\n', 'x.test', MX), false)
    const hostile = `Authentication-Results: mx.test; a${' dkim=pass=0'.repeat(1 << 14)}\r\n`
    assert.equal(alignedFrom(hostile, 'x.test', MX), false)
    assert.equal(alignedFrom('Subject: none\r\n', 'x.test', MX), false)
    // another host's field on top: this server did not write it
    const elsewhere = 'Authentication-Results: evil.test; dmarc=pass header.from=x.test\r\n'
    assert.equal(alignedFrom(elsewhere, 'x.test', MX), false)
    assert.equal(alignedFrom(elsewhere, 'x.test', ['mx.test', 'evil.test']), true)
    // an IDN is aligned whichever way the header and the result spell it
    for (const [header, result] of [
      ['bücher.example', 'xn--bcher-kva.example'],
      ['xn--bcher-kva.example', 'BÜCHER.example'],
      ['bu\u0308cher.example', 'xn--bcher-kva.example'],
    ] as const)
      assert.equal(
        alignedFrom(`Authentication-Results: mx.test; dmarc=pass header.from=${result}\r\n`, header, MX),
        true,
        `${header} / ${result}`,
      )
    // a forged field this server renamed (RFC 8601 §5) is evidence, never a result
    const renamed = 'Original-Authentication-Results: mx.test; dmarc=pass header.from=x.test\r\n'
    assert.equal(alignedFrom(renamed, 'x.test', MX), false)
    assert.equal(alignedFrom(`${renamed}Authentication-Results: mx.test; none\r\n`, 'x.test', MX), false)
  })

  it('reads only method results and properties, never comments or quoted values (RFC 8601 §2.2)', () => {
    const ar = (resinfo: string) => `Authentication-Results: mx.test;\r\n\t${resinfo}\r\n`
    // mailauth quotes a DKIM selector it cannot write as a token: a sender's `s=dmarc=pass` failed signature
    for (const forged of [
      'dkim=fail (bad signature) header.i=@evil.test header.s="dmarc=pass" header.a=rsa-sha256',
      'dkim=pass header.i=@evil.test header.s="x header.d=x.test y" header.d=evil.test',
      'dkim=pass header.d=evil.test (dmarc=pass header.from=x.test)',
      'dkim=fail (dkim=pass header.d=x.test) header.d=x.test',
      'dmarc=fail (p=none dmarc=pass) header.from=x.test',
      'dmarc=pass header.from=evil.test',
      'dmarc=pass header.from="x.test"x',
      'spf=pass smtp.mailfrom="a;dmarc=pass header.from=x.test"',
      'dkim=pass (a \\) (dmarc=pass) header.d=x.test) header.d=evil.test',
      'dkim=pass header.d=evil.test (unterminated; dmarc=pass header.from=x.test',
      'dkim=pass header.s="unterminated; dmarc=pass header.from=x.test',
      '=pass header.d=x.test',
    ])
      assert.equal(alignedFrom(ar(forged), 'x.test', MX), false, forged)
    assert.equal(alignedFrom(ar('dmarc=pass (p=NONE sp=NONE arc=none) header.from=X.test'), 'x.test', MX), true)
    assert.equal(alignedFrom(ar('dkim=pass (2048-bit) header.d=x.test header.s="a b"; spf=fail'), 'x.test', MX), true)
    assert.equal(alignedFrom(ar('dkim/1=pass header.d="x\\.test" header.b=a=='), 'x.test', MX), true)
    assert.equal(alignedFrom('Authentication-Results: mx.test; none\r\n', 'x.test', MX), false)
  })

  it('leaves deliveries without an iTIP part, a stored copy or a scheduler alone, and logs failures', async () => {
    const lines: string[] = []
    const log = {
      info: (l: string) => lines.push(l),
      warn: (l: string) => lines.push(`warn ${l}`),
    } as unknown as Logger
    const hook = (imipPlugin as unknown as { hooks: { delivered_local: (ctx: unknown, o: unknown) => Promise<void> } })
      .hooks.delivered_local
    const ctx = (services: Record<string, unknown>, root: unknown) => ({
      log,
      signal: undefined,
      services: { find: (ref: { id: string }) => services[ref.id] },
      delivery: { index: { root }, item: { mailFrom: { address: 'c@x' } }, rcpt: { address: { address: 'a@x' } } },
    })
    const stored = { outcome: 'stored', account: 'a', mailbox: { id: 'm' }, uid: 1 }
    await hook(ctx({}, part('text', 'calendar', { method: 'REPLY' })), { outcome: 'discarded' })
    await hook(ctx({}, part('text', 'plain', {})), stored)
    await hook(
      ctx(
        { 'groupware.imip': {}, 'store.service': { open: async () => Promise.reject(new Error('no store')) } },
        part('text', 'calendar', { method: 'REPLY' }),
      ),
      stored,
    )
    assert.match(lines.join('\n'), /warn iMIP for a not applied: no store/)
  })
})
