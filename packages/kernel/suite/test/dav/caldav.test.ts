import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { recurrenceExpander } from '#groupware'
import { davFixture, find, props, statuses, text } from './support.ts'

const CALS = '/dav/calendars/acct-alice'
const NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:i="http://apple.com/ns/ical/"'

const vevent = (uid: string, lines: readonly string[], extra: readonly string[] = []) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    ...extra,
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20260101T000000Z',
    ...lines,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

const vtodo = (uid: string, lines: readonly string[] = []) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20260101T000000Z',
    ...lines,
    'END:VTODO',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

const EVENTS: Readonly<Record<string, string>> = {
  'morning.ics': vevent('morning', [
    'DTSTART:20260302T090000Z',
    'DTEND:20260302T100000Z',
    'SUMMARY:Standup meeting',
    'ATTENDEE;CN=Bob;PARTSTAT=ACCEPTED:mailto:bob@x.test',
  ]),
  'lunch.ics': vevent('lunch', [
    'DTSTART:20260302T120000Z',
    'DTEND:20260302T130000Z',
    'SUMMARY:Lunch',
    'STATUS:TENTATIVE',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'DESCRIPTION:x',
    'TRIGGER;VALUE=DATE-TIME:20260302T114500Z',
    'END:VALARM',
  ]),
  'free.ics': vevent('free', [
    'DTSTART:20260302T150000Z',
    'DTEND:20260302T160000Z',
    'SUMMARY:Gym',
    'TRANSP:TRANSPARENT',
  ]),
  'floating.ics': vevent('floating', ['DTSTART:20260303T090000', 'DTEND:20260303T100000', 'SUMMARY:Floating']),
  'berlin.ics': vevent('berlin', [
    'DTSTART;TZID=Europe/Berlin:20260304T090000',
    'DTEND;TZID=Europe/Berlin:20260304T100000',
    'SUMMARY:Berlin',
  ]),
  'weekly.ics': vevent('weekly', [
    'DTSTART:20260305T090000Z',
    'DTEND:20260305T100000Z',
    'RRULE:FREQ=WEEKLY',
    'SUMMARY:Weekly',
  ]),
}

async function seeded(config: Record<string, unknown> = {}) {
  const f = davFixture({ config })
  for (const [name, body] of Object.entries(EVENTS))
    assert.equal(
      (await f.request('PUT', `${CALS}/default/${name}`, { body, headers: { 'content-type': 'text/calendar' } }))
        .status,
      201,
      name,
    )
  assert.equal(
    (
      await f.request('PUT', `${CALS}/default/task.ics`, {
        body: vtodo('task', ['DUE:20260310T170000Z', 'SUMMARY:Report']),
      })
    ).status,
    201,
  )
  return f
}

const query = (filter: string, extra = '', prop = '<d:getetag/>') =>
  `<c:calendar-query ${NS}><d:prop>${prop}</d:prop><c:filter>${filter}</c:filter>${extra}</c:calendar-query>`
const inEvent = (inner: string) =>
  `<c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">${inner}</c:comp-filter></c:comp-filter>`

async function hits(
  f: Awaited<ReturnType<typeof seeded>>,
  filter: string,
  path = `${CALS}/default/`,
  extra = '',
): Promise<string[]> {
  const ms = await f.multistatus('REPORT', path, query(filter, extra), { depth: '1' })
  return [...props(ms).keys()].map((h) => h.split('/').pop() as string).sort()
}

describe('MKCALENDAR (RFC 4791 §5.3.1)', () => {
  it('creates a calendar with the properties it sets and serves them', async () => {
    const f = davFixture()
    const res = await f.request('MKCALENDAR', `${CALS}/work/`, {
      body: `<c:mkcalendar ${NS}><d:set><d:prop><d:displayname>Work</d:displayname><c:calendar-description>Job</c:calendar-description><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set><c:calendar-timezone-id>Europe/Berlin</c:calendar-timezone-id><i:calendar-color>#00FF00</i:calendar-color></d:prop></d:set></c:mkcalendar>`,
    })
    assert.equal(res.status, 201)
    const p = props(
      await f.multistatus(
        'PROPFIND',
        `${CALS}/work/`,
        `<d:propfind ${NS}><d:prop><d:resourcetype/><d:displayname/><c:calendar-description/><c:supported-calendar-component-set/><c:calendar-timezone-id/><c:calendar-timezone/><c:schedule-calendar-transp/><c:supported-calendar-data/><c:max-resource-size/><c:max-instances/><c:supported-collation-set/><d:supported-report-set/></d:prop></d:propfind>`,
        { depth: '0' },
      ),
    ).get(`${CALS}/work/`)
    assert.ok(p)
    assert.ok(find(p.get('{DAV:}resourcetype')?.el as never, '{urn:ietf:params:xml:ns:caldav}calendar'))
    assert.equal(p.get('{urn:ietf:params:xml:ns:caldav}calendar-description')?.el.children[0], 'Job')
    assert.equal(
      find(
        p.get('{urn:ietf:params:xml:ns:caldav}supported-calendar-component-set')?.el as never,
        '{urn:ietf:params:xml:ns:caldav}comp',
      )?.attrs.name,
      'VTODO',
    )
    assert.equal(p.get('{urn:ietf:params:xml:ns:caldav}calendar-timezone-id')?.el.children[0], 'Europe/Berlin')
    assert.match(
      p.get('{urn:ietf:params:xml:ns:caldav}calendar-timezone')?.el.children[0] as string,
      /BEGIN:VTIMEZONE\r\nTZID:Europe\/Berlin/,
    )
    assert.ok(
      find(
        p.get('{urn:ietf:params:xml:ns:caldav}schedule-calendar-transp')?.el as never,
        '{urn:ietf:params:xml:ns:caldav}opaque',
      ),
    )
    for (const name of ['supported-calendar-data', 'max-resource-size', 'max-instances', 'supported-collation-set'])
      assert.equal(p.get(`{urn:ietf:params:xml:ns:caldav}${name}`)?.status, 200, name)
    assert.ok(find(p.get('{DAV:}supported-report-set')?.el as never, '{urn:ietf:params:xml:ns:caldav}free-busy-query'))
    const todoOnly = await f.request('PUT', `${CALS}/work/e.ics`, { body: EVENTS['morning.ics'] })
    assert.equal(todoOnly.status, 403)
    assert.match(await todoOnly.text(), /supported-calendar-component/)
    assert.equal((await f.request('PUT', `${CALS}/work/t.ics`, { body: vtodo('t') })).status, 201)
    assert.equal((await f.request('MKCALENDAR', `${CALS}/plain/`)).status, 201)
  })

  it('refuses existing, misplaced and badly specified calendars', async () => {
    const f = davFixture()
    const exists = await f.request('MKCALENDAR', `${CALS}/default/`)
    assert.equal(exists.status, 403)
    assert.match(await exists.text(), /resource-must-be-null/)
    const book = await f.request('MKCALENDAR', '/dav/addressbooks/acct-alice/x/')
    assert.equal(book.status, 403)
    assert.match(await book.text(), /calendar-collection-location-ok/)
    const nested = await f.request('MKCALENDAR', `${CALS}/default/inner/`)
    assert.equal(nested.status, 403)
    assert.match(await nested.text(), /calendar-collection-location-ok/)
    assert.equal((await f.request('MKCALENDAR', `${CALS}/x/`, { body: `<d:mkcol ${NS}/>` })).status, 415)
    const bad = async (prop: string, expect: RegExp) => {
      const res = await f.request('MKCALENDAR', `${CALS}/bad/`, {
        body: `<c:mkcalendar ${NS}><d:set><d:prop><d:displayname>B</d:displayname>${prop}</d:prop></d:set></c:mkcalendar>`,
      })
      assert.equal(res.status, 207)
      const body = await res.text()
      assert.match(body, expect)
      assert.match(body, /424 Failed Dependency/)
    }
    await bad('<d:getetag>x</d:getetag>', /cannot-modify-protected-property/)
    await bad('<c:calendar-timezone-id>Mars/Olympus</c:calendar-timezone-id>', /valid-timezone/)
    await bad(
      '<c:supported-calendar-component-set><c:comp name="VPOLL"/></c:supported-calendar-component-set>',
      /supported-calendar-component/,
    )
    await bad('<c:supported-calendar-component-set/>', /supported-calendar-component/)
    await bad(
      '<c:calendar-timezone>BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:x\r\nBEGIN:VEVENT\r\nUID:x\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n</c:calendar-timezone>',
      /valid-calendar-data/,
    )
    await bad('<c:calendar-timezone>not ical</c:calendar-timezone>', /valid-calendar-data/)
    assert.equal((await f.request('PROPFIND', `${CALS}/bad/`, { headers: { depth: '0' } })).status, 404)
  })

  it('patches the time zone and transparency but not the component set', async () => {
    const f = davFixture()
    const zoneText =
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:x\r\nBEGIN:VTIMEZONE\r\nTZID:America/New_York\r\nBEGIN:STANDARD\r\nDTSTART:19701101T020000\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nEND:VCALENDAR\r\n'
    const ok = props(
      await f.multistatus(
        'PROPPATCH',
        `${CALS}/default/`,
        `<d:propertyupdate ${NS}><d:set><d:prop><c:calendar-timezone>${zoneText}</c:calendar-timezone><c:schedule-calendar-transp><c:transparent/></c:schedule-calendar-transp></d:prop></d:set></d:propertyupdate>`,
      ),
    ).get(`${CALS}/default/`)
    for (const [, v] of ok ?? []) assert.equal(v.status, 200)
    const p = props(
      await f.multistatus(
        'PROPFIND',
        `${CALS}/default/`,
        `<d:propfind ${NS}><d:prop><c:calendar-timezone-id/><c:schedule-calendar-transp/></d:prop></d:propfind>`,
        { depth: '0' },
      ),
    ).get(`${CALS}/default/`)
    assert.equal(p?.get('{urn:ietf:params:xml:ns:caldav}calendar-timezone-id')?.el.children[0], 'America/New_York')
    assert.ok(
      find(
        p?.get('{urn:ietf:params:xml:ns:caldav}schedule-calendar-transp')?.el as never,
        '{urn:ietf:params:xml:ns:caldav}transparent',
      ),
    )
    const comps = props(
      await f.multistatus(
        'PROPPATCH',
        `${CALS}/default/`,
        `<d:propertyupdate ${NS}><d:set><d:prop><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></d:prop></d:set></d:propertyupdate>`,
      ),
    ).get(`${CALS}/default/`)
    assert.equal(comps?.get('{urn:ietf:params:xml:ns:caldav}supported-calendar-component-set')?.status, 403)
    await f.multistatus(
      'PROPPATCH',
      `${CALS}/default/`,
      `<d:propertyupdate ${NS}><d:remove><d:prop><c:calendar-timezone/><c:calendar-timezone-id/><c:schedule-calendar-transp/></d:prop></d:remove></d:propertyupdate>`,
    )
    const gone = props(
      await f.multistatus(
        'PROPFIND',
        `${CALS}/default/`,
        `<d:propfind ${NS}><d:prop><c:calendar-timezone-id/><c:calendar-timezone/></d:prop></d:propfind>`,
        { depth: '0' },
      ),
    ).get(`${CALS}/default/`)
    assert.equal(gone?.get('{urn:ietf:params:xml:ns:caldav}calendar-timezone-id')?.status, 404)
    assert.equal(gone?.get('{urn:ietf:params:xml:ns:caldav}calendar-timezone')?.status, 404)
  })
})

describe('calendar-query (RFC 4791 §7.8)', () => {
  it('filters by component time range, with the index', async () => {
    const f = await seeded()
    const range = (s: string, e: string) => inEvent(`<c:time-range start="${s}" end="${e}"/>`)
    assert.deepEqual(await hits(f, range('20260302T000000Z', '20260302T110000Z')), ['morning.ics'])
    assert.deepEqual(await hits(f, range('20260302T113000Z', '20260302T170000Z')), ['free.ics', 'lunch.ics'])
    assert.deepEqual(await hits(f, inEvent('<c:time-range start="20260304T075000Z" end="20260304T081000Z"/>')), [
      'berlin.ics',
    ])
    // a recurring event is a candidate without the expander
    assert.deepEqual(await hits(f, range('20260320T000000Z', '20260321T000000Z')), ['weekly.ics'])
    assert.deepEqual(await hits(f, inEvent('<c:time-range start="20270101T000000Z"/>')), ['weekly.ics'])
    assert.deepEqual(await hits(f, inEvent('<c:time-range end="20260302T093000Z"/>')), ['morning.ics'])
    assert.deepEqual(
      await hits(
        f,
        '<c:comp-filter name="VCALENDAR"><c:comp-filter name="VTODO"><c:time-range start="20260310T000000Z" end="20260311T000000Z"/></c:comp-filter></c:comp-filter>',
      ),
      ['task.ics'],
    )
    assert.deepEqual(await hits(f, '<c:comp-filter name="VCALENDAR"><c:comp-filter name="VTODO"/></c:comp-filter>'), [
      'task.ics',
    ])
    assert.deepEqual(await hits(f, '<c:comp-filter name="VCALENDAR"/>'), [...Object.keys(EVENTS), 'task.ics'].sort())
  })

  it('reads floating times in the calendar zone or the request zone (RFC 7809)', async () => {
    const f = await seeded()
    const nineUtc = inEvent('<c:time-range start="20260303T085900Z" end="20260303T090100Z"/>')
    assert.deepEqual(await hits(f, nineUtc), ['floating.ics'])
    assert.deepEqual(await hits(f, nineUtc, `${CALS}/default/`, '<c:timezone-id>America/New_York</c:timezone-id>'), [])
    assert.deepEqual(
      await hits(
        f,
        inEvent('<c:time-range start="20260303T135900Z" end="20260303T140100Z"/>'),
        `${CALS}/default/`,
        '<c:timezone-id>America/New_York</c:timezone-id>',
      ),
      ['floating.ics'],
    )
    const zone =
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:x\r\nBEGIN:VTIMEZONE\r\nTZID:Asia/Tokyo\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:+0900\r\nTZOFFSETTO:+0900\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nEND:VCALENDAR\r\n'
    assert.deepEqual(
      await hits(
        f,
        inEvent('<c:time-range start="20260303T000000Z" end="20260303T000100Z"/>'),
        `${CALS}/default/`,
        `<c:timezone>${zone}</c:timezone>`,
      ),
      ['floating.ics'],
    )
    const res = await f.request('REPORT', `${CALS}/default/`, {
      body: query(nineUtc, '<c:timezone-id>Nowhere/None</c:timezone-id>'),
    })
    assert.equal(res.status, 403)
    assert.match(await res.text(), /valid-timezone/)
    const bad = await f.request('REPORT', `${CALS}/default/`, {
      body: query(
        nineUtc,
        '<c:timezone>BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:Asia/Tokyo\r\nEND:VTIMEZONE\r\nEND:VCALENDAR\r\n</c:timezone>',
      ),
    })
    assert.equal(bad.status, 403)
    assert.match(await bad.text(), /valid-calendar-data/)
  })

  it('tests properties, parameters, text and alarms', async () => {
    const f = await seeded()
    assert.deepEqual(
      await hits(f, inEvent('<c:prop-filter name="SUMMARY"><c:text-match>MEETING</c:text-match></c:prop-filter>')),
      ['morning.ics'],
    )
    assert.deepEqual(
      await hits(
        f,
        inEvent(
          '<c:prop-filter name="SUMMARY"><c:text-match collation="i;octet">MEETING</c:text-match></c:prop-filter>',
        ),
      ),
      [],
    )
    assert.deepEqual(
      await hits(
        f,
        inEvent('<c:prop-filter name="SUMMARY"><c:text-match negate-condition="yes">l</c:text-match></c:prop-filter>'),
      ),
      ['free.ics', 'morning.ics'],
    )
    assert.deepEqual(
      await hits(
        f,
        inEvent('<c:prop-filter name="STATUS"><c:is-not-defined/></c:prop-filter><c:prop-filter name="TRANSP"/>'),
      ),
      ['free.ics'],
    )
    assert.deepEqual(
      await hits(
        f,
        inEvent(
          '<c:prop-filter name="ATTENDEE"><c:param-filter name="PARTSTAT"><c:text-match>accepted</c:text-match></c:param-filter><c:param-filter name="ROLE"><c:is-not-defined/></c:param-filter><c:param-filter name="CN"/></c:prop-filter>',
        ),
      ),
      ['morning.ics'],
    )
    assert.deepEqual(
      await hits(f, inEvent('<c:prop-filter name="ATTENDEE"><c:param-filter name="RSVP"/></c:prop-filter>')),
      [],
    )
    assert.deepEqual(
      await hits(
        f,
        inEvent(
          '<c:prop-filter name="DTSTART"><c:time-range start="20260304T080000Z" end="20260304T080100Z"/></c:prop-filter>',
        ),
      ),
      ['berlin.ics'],
    )
    assert.deepEqual(
      await hits(
        f,
        inEvent(
          '<c:prop-filter name="DTSTART"><c:time-range start="20260303T090000Z" end="20260303T090100Z"/></c:prop-filter>',
        ),
      ),
      ['floating.ics'],
    )
    assert.deepEqual(
      await hits(
        f,
        inEvent(
          '<c:prop-filter name="DTSTAMP"><c:time-range start="20250101T000000Z" end="20250102T000000Z"/></c:prop-filter>',
        ),
      ),
      [],
    )
    assert.deepEqual(
      await hits(
        f,
        inEvent(
          '<c:comp-filter name="VALARM"><c:time-range start="20260302T114000Z" end="20260302T115000Z"/></c:comp-filter>',
        ),
      ),
      ['lunch.ics'],
    )
    assert.deepEqual(
      await hits(
        f,
        inEvent(
          '<c:comp-filter name="VALARM"><c:time-range start="20260302T100000Z" end="20260302T101000Z"/></c:comp-filter>',
        ),
      ),
      [],
    )
    assert.deepEqual(
      await hits(
        f,
        inEvent(
          '<c:comp-filter name="VALARM"><c:is-not-defined/></c:comp-filter><c:prop-filter name="SUMMARY"><c:text-match>lunch</c:text-match></c:prop-filter>',
        ),
      ),
      [],
    )
    assert.deepEqual(
      await hits(
        f,
        '<c:comp-filter name="VCALENDAR"><c:comp-filter name="VTIMEZONE"><c:is-not-defined/></c:comp-filter><c:comp-filter name="VEVENT"><c:comp-filter name="X-THING"/></c:comp-filter></c:comp-filter>',
      ),
      [],
    )
  })

  it('refuses invalid filters (CALDAV:valid-filter) and an unknown collation', async () => {
    const f = await seeded()
    for (const filter of [
      '',
      '<c:comp-filter name="VEVENT"/>',
      '<c:comp-filter name="VCALENDAR"><c:time-range start="20260101T000000Z"/></c:comp-filter>',
      '<c:comp-filter name="VCALENDAR"><c:comp-filter name="VALARM"/></c:comp-filter>',
      '<c:comp-filter name="VCALENDAR"><c:comp-filter name="VTIMEZONE"><c:time-range start="20260101T000000Z"/></c:comp-filter></c:comp-filter>',
      inEvent('<c:comp-filter name="VEVENT"/>'),
      inEvent('<c:prop-filter name="SUMMARY"><c:time-range start="20260101T000000Z"/></c:prop-filter>'),
      inEvent('<c:time-range start="20260101" end="20260102"/>'),
    ]) {
      const res = await f.request('REPORT', `${CALS}/default/`, { body: query(filter) })
      assert.equal(res.status, 403, filter)
      assert.match(await res.text(), /valid-filter/)
    }
    assert.equal(
      (await f.request('REPORT', `${CALS}/default/`, { body: query(inEvent('<c:time-range/>')) })).status,
      400,
    )
    assert.equal(
      (
        await f.request('REPORT', `${CALS}/default/`, {
          body: query(inEvent('<c:time-range start="20260102T000000Z" end="20260101T000000Z"/>')),
        })
      ).status,
      403,
    )
    assert.equal(
      (await f.request('REPORT', `${CALS}/default/`, { body: query(inEvent('<c:prop-filter/>')) })).status,
      400,
    )
    const coll = await f.request('REPORT', `${CALS}/default/`, {
      body: query(
        inEvent('<c:prop-filter name="SUMMARY"><c:text-match collation="i;klingon">x</c:text-match></c:prop-filter>'),
      ),
    })
    assert.equal(coll.status, 403)
    assert.match(await coll.text(), /cal:supported-collation/)
  })

  it('runs across the home and on one object, and truncates at max_results', async () => {
    const f = await seeded()
    await f.request('MKCALENDAR', `${CALS}/other/`)
    await f.request('PUT', `${CALS}/other/o.ics`, {
      body: vevent('o', ['DTSTART:20260302T090000Z', 'DURATION:PT1H', 'SUMMARY:Other']),
    })
    const home = await f.multistatus(
      'REPORT',
      `${CALS}/`,
      query(inEvent('<c:time-range start="20260302T000000Z" end="20260302T110000Z"/>')),
      { depth: '1' },
    )
    assert.deepEqual([...props(home).keys()].sort(), [`${CALS}/default/morning.ics`, `${CALS}/other/o.ics`])
    const one = await f.multistatus('REPORT', `${CALS}/default/lunch.ics`, query(inEvent('')))
    assert.deepEqual([...props(one).keys()], [`${CALS}/default/lunch.ics`])
    const small = await seeded({ limits: { max_results: '2' } })
    const all = await small.multistatus('REPORT', `${CALS}/default/`, query('<c:comp-filter name="VCALENDAR"/>'))
    assert.equal(statuses(all).get(`${CALS}/default/`), 507)
    const narrowed = await small.multistatus('REPORT', `${CALS}/default/`, query(inEvent('')))
    assert.equal(statuses(narrowed).get(`${CALS}/default/`), 507)
  })
})

describe('calendar-data (RFC 4791 §9.6) and calendar-multiget (§7.9)', () => {
  const multiget = (hrefs: readonly string[], data = '<c:calendar-data/>') =>
    `<c:calendar-multiget ${NS}><d:prop><d:getetag/>${data}</d:prop>${hrefs.map((h) => `<d:href>${h}</d:href>`).join('')}</c:calendar-multiget>`
  const dataOf = async (
    f: Awaited<ReturnType<typeof seeded>>,
    href: string,
    data: string,
    headers: Record<string, string> = {},
  ) => {
    const ms = await f.multistatus('REPORT', `${CALS}/default/`, multiget([href], data), headers)
    return props(ms).get(href)?.get('{urn:ietf:params:xml:ns:caldav}calendar-data')?.el.children[0] as string
  }

  it('returns stored bytes, selected components and properties, jCal, and added time zones', async () => {
    const f = await seeded()
    const href = `${CALS}/default/lunch.ics`
    assert.equal(await dataOf(f, href, '<c:calendar-data/>'), EVENTS['lunch.ics'])
    const partial = await dataOf(
      f,
      href,
      '<c:calendar-data><c:comp name="VCALENDAR"><c:prop name="VERSION"/><c:comp name="VEVENT"><c:prop name="SUMMARY"/><c:prop name="UID" novalue="yes"/></c:comp></c:comp></c:calendar-data>',
    )
    assert.match(
      partial,
      /^BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:\r\nSUMMARY:Lunch\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n$/,
    )
    const all = await dataOf(
      f,
      href,
      '<c:calendar-data><c:comp name="VCALENDAR"><c:allprop/><c:allcomp/></c:comp></c:calendar-data>',
    )
    assert.match(all, /BEGIN:VALARM/)
    const json = JSON.parse(await dataOf(f, href, '<c:calendar-data content-type="application/calendar+json"/>'))
    assert.equal(json[0], 'vcalendar')
    const berlin = `${CALS}/default/berlin.ics`
    assert.doesNotMatch(await dataOf(f, berlin, '<c:calendar-data/>'), /VTIMEZONE/)
    assert.match(
      await dataOf(f, berlin, '<c:calendar-data/>', { 'caldav-timezones': 'T' }),
      /BEGIN:VTIMEZONE\r\nTZID:Europe\/Berlin/,
    )
    for (const data of [
      '<c:calendar-data content-type="text/plain"/>',
      '<c:calendar-data version="1.0"/>',
      '<c:calendar-data><c:expand start="x"/></c:calendar-data>',
    ]) {
      const res = await f.request('REPORT', `${CALS}/default/`, { body: multiget([href], data) })
      assert.equal(res.status, data.includes('expand') ? 400 : 403, data)
    }
  })

  it('gets objects by href from a calendar and from the home', async () => {
    const f = await seeded()
    await f.request('MKCALENDAR', `${CALS}/other/`)
    await f.request('PUT', `${CALS}/other/o.ics`, { body: vevent('o', ['DTSTART:20260302T090000Z', 'SUMMARY:Other']) })
    const st = statuses(
      await f.multistatus(
        'REPORT',
        `${CALS}/default/`,
        multiget([`${CALS}/default/morning.ics`, `${CALS}/other/o.ics`]),
      ),
    )
    assert.equal(st.get(`${CALS}/other/o.ics`), 404)
    const home = props(
      await f.multistatus(
        'REPORT',
        `${CALS}/`,
        multiget([`${CALS}/default/morning.ics`, `${CALS}/other/o.ics`, `${CALS}/gone/x.ics`]),
      ),
    )
    assert.ok(home.get(`${CALS}/other/o.ics`)?.has('{DAV:}getetag'))
    assert.ok(home.get(`${CALS}/default/morning.ics`))
  })

  it('refuses a multiget naming more hrefs than max_results', async () => {
    const f = await seeded({ limits: { max_results: '2' } })
    const hrefs = ['a', 'b', 'c'].map((c) => `${CALS}/${c}/x.ics`)
    const res = await f.request('REPORT', `${CALS}/`, {
      body: multiget(hrefs),
      headers: { 'content-type': 'application/xml' },
    })
    assert.equal(res.status, 507)
    assert.match(await res.text(), /number-of-matches-within-limits/)
    assert.equal((await f.request('REPORT', `${CALS}/`, { body: multiget(hrefs.slice(1)) })).status, 207)
  })

  it('serves a GET as stored', async () => {
    const f = await seeded()
    const res = await f.request('GET', `${CALS}/default/berlin.ics`)
    assert.equal(await res.text(), EVENTS['berlin.ics'])
  })

  it('adds VTIMEZONEs to a GET with CalDAV-Timezones: T (RFC 7809 §3.2) and serves jCal (RFC 7265)', async () => {
    const f = await seeded()
    const res = await f.request('GET', `${CALS}/default/berlin.ics`, { headers: { 'caldav-timezones': 'T' } })
    assert.match(await res.text(), /BEGIN:VTIMEZONE\r\nTZID:Europe\/Berlin/)
    const json = await f.request('GET', `${CALS}/default/berlin.ics`, {
      headers: { accept: 'application/calendar+json' },
    })
    assert.equal(json.headers.get('content-type'), 'application/calendar+json')
    assert.equal(JSON.parse(await json.text())[0], 'vcalendar')
  })
})

describe('free-busy-query (RFC 4791 §7.10)', () => {
  const fb = (s: string, e: string) =>
    `<c:free-busy-query ${NS}><c:time-range start="${s}" end="${e}"/></c:free-busy-query>`

  it('merges busy instances per FBTYPE, clipped to the range, skipping transparent ones', async () => {
    const f = await seeded()
    await f.request('PUT', `${CALS}/default/overlap.ics`, {
      body: vevent('overlap', ['DTSTART:20260302T093000Z', 'DTEND:20260302T103000Z']),
    })
    const res = await f.request('REPORT', `${CALS}/default/`, { body: fb('20260302T000000Z', '20260302T123000Z') })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'text/calendar; charset=utf-8')
    const body = (await res.text()).replace(/\r\n /g, '')
    assert.match(body, /FREEBUSY;FBTYPE=BUSY:20260302T090000Z\/20260302T103000Z\r\n/)
    assert.match(body, /FREEBUSY;FBTYPE=BUSY-TENTATIVE:20260302T120000Z\/20260302T123000Z\r\n/)
    // only FREEBUSY lines: DTSTAMP is the current time and may contain 1500
    assert.doesNotMatch(body, /FREEBUSY[^\r\n]*1500/)
    assert.match(body, /DTSTART:20260302T000000Z/)
  })

  it('reads floating times in the calendar zone and covers the home without transparent calendars', async () => {
    const f = await seeded()
    await f.request('PROPPATCH', `${CALS}/default/`, {
      body: `<d:propertyupdate ${NS}><d:set><d:prop><c:calendar-timezone-id>America/New_York</c:calendar-timezone-id></d:prop></d:set></d:propertyupdate>`,
    })
    const body = await (
      await f.request('REPORT', `${CALS}/default/`, { body: fb('20260303T000000Z', '20260304T000000Z') })
    ).text()
    assert.match(body, /FREEBUSY;FBTYPE=BUSY:20260303T140000Z\/20260303T150000Z/)
    await f.request('MKCALENDAR', `${CALS}/hidden/`, {
      body: `<c:mkcalendar ${NS}><d:set><d:prop><c:schedule-calendar-transp><c:transparent/></c:schedule-calendar-transp></d:prop></d:set></c:mkcalendar>`,
    })
    await f.request('PUT', `${CALS}/hidden/h.ics`, {
      body: vevent('h', ['DTSTART:20260303T200000Z', 'DTEND:20260303T210000Z']),
    })
    const home = await (
      await f.request('REPORT', `${CALS}/`, {
        body: fb('20260303T000000Z', '20260304T000000Z'),
        headers: { depth: '1' },
      })
    ).text()
    assert.doesNotMatch(home, /20260303T200000Z/)
    const own = await (
      await f.request('REPORT', `${CALS}/hidden/`, { body: fb('20260303T000000Z', '20260304T000000Z') })
    ).text()
    assert.match(own, /20260303T200000Z/)
  })

  it('needs a bounded time range', async () => {
    const f = davFixture()
    assert.equal((await f.request('REPORT', `${CALS}/default/`, { body: `<c:free-busy-query ${NS}/>` })).status, 400)
    assert.equal(
      (
        await f.request('REPORT', `${CALS}/default/`, {
          body: `<c:free-busy-query ${NS}><c:time-range start="20260101T000000Z"/></c:free-busy-query>`,
        })
      ).status,
      400,
    )
  })
})

describe('calendar edges', () => {
  it('answers time ranges from the index and the expander', async () => {
    const f = davFixture({ expander: recurrenceExpander })
    const put = (name: string, body: string) => f.request('PUT', `${CALS}/default/${name}`, { body })
    await put(
      'a.ics',
      vevent('a', [
        'DTSTART:20260302T090000Z',
        'DTEND:20260302T100000Z',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'DESCRIPTION:x',
        'TRIGGER;VALUE=DATE-TIME:20260302T084500Z',
        'END:VALARM',
      ]),
    )
    await put('far.ics', vevent('far', ['DTSTART:20350302T090000Z', 'DTEND:20350302T100000Z']))
    await put(
      'weekly.ics',
      vevent('weekly', [
        'DTSTART:20260305T090000Z',
        'DTEND:20260305T100000Z',
        'RRULE:FREQ=WEEKLY;UNTIL=20260326T090000Z',
      ]),
    )
    await put(
      'farweekly.ics',
      vevent('farweekly', ['DTSTART:20350305T090000Z', 'DTEND:20350305T100000Z', 'RRULE:FREQ=WEEKLY']),
    )
    await put('farfloat.ics', vevent('farfloat', ['DTSTART:20350401T090000', 'DTEND:20350401T100000']))
    const q = (s: string, e: string) => hits(f as never, inEvent(`<c:time-range start="${s}" end="${e}"/>`))
    assert.deepEqual(await q('20260302T000000Z', '20260303T000000Z'), ['a.ics'])
    assert.deepEqual(await q('20350302T000000Z', '20350303T000000Z'), ['far.ics'])
    assert.deepEqual(await q('20350312T000000Z', '20350313T000000Z'), ['farweekly.ics'])
    assert.deepEqual(
      await hits(f as never, inEvent('<c:time-range start="20350401T085900Z"/>')),
      ['far.ics', 'farfloat.ics', 'farweekly.ics'].filter((n) => n !== 'far.ics'),
    )
    assert.deepEqual(
      await hits(
        f as never,
        inEvent(
          '<c:comp-filter name="VALARM"><c:time-range start="20260302T084000Z" end="20260302T085000Z"/></c:comp-filter>',
        ),
      ),
      ['a.ics'],
    )
    // beyond the window the alarm's own trigger answers: a.ics's absolute one is in 2026, not in 2035
    assert.deepEqual(
      await hits(
        f as never,
        inEvent(
          '<c:comp-filter name="VALARM"><c:time-range start="20350302T084000Z" end="20350302T085000Z"/></c:comp-filter>',
        ),
      ),
      [],
    )
  })

  it('limits a recurring candidate to its first start and its UNTIL without the expander', async () => {
    const f = davFixture()
    await f.request('PUT', `${CALS}/default/w.ics`, {
      body: vevent('w', [
        'DTSTART:20260305T090000Z',
        'DTEND:20260305T100000Z',
        'RRULE:FREQ=WEEKLY;UNTIL=20260326T090000Z',
      ]),
    })
    const q = (s: string, e: string) => hits(f as never, inEvent(`<c:time-range start="${s}" end="${e}"/>`))
    assert.deepEqual(await q('20260301T000000Z', '20260302T000000Z'), [])
    assert.deepEqual(await q('20260312T000000Z', '20260313T000000Z'), ['w.ics'])
    assert.deepEqual(await q('20260401T000000Z', '20260402T000000Z'), [])
    assert.deepEqual(
      await hits(
        f as never,
        inEvent(
          '<c:comp-filter name="VALARM"><c:time-range start="20260301T000000Z" end="20260302T000000Z"/></c:comp-filter>',
        ),
      ),
      [],
    )
  })

  it('matches dateless to-dos, all-day dates, structured values and multi-valued parameters', async () => {
    const f = davFixture()
    await f.request('PUT', `${CALS}/default/t.ics`, { body: vtodo('t', ['SUMMARY:Someday']) })
    await f.request('PUT', `${CALS}/default/day.ics`, {
      body: vevent('day', [
        'DTSTART;VALUE=DATE:20260310',
        'SUMMARY:Holiday',
        'GEO:37.386013;-122.082932',
        'ATTENDEE;DELEGATED-TO="mailto:a@x.test","mailto:b@x.test":mailto:c@x.test',
      ]),
    })
    assert.deepEqual(
      await hits(
        f as never,
        '<c:comp-filter name="VCALENDAR"><c:comp-filter name="VTODO"><c:time-range start="20300101T000000Z" end="20300102T000000Z"/></c:comp-filter></c:comp-filter>',
      ),
      ['t.ics'],
    )
    assert.deepEqual(
      await hits(
        f as never,
        inEvent(
          '<c:prop-filter name="DTSTART"><c:time-range start="20260310T000000Z" end="20260310T000100Z"/></c:prop-filter>',
        ),
      ),
      ['day.ics'],
    )
    assert.deepEqual(
      await hits(
        f as never,
        inEvent('<c:prop-filter name="GEO"><c:text-match>37.386013;-122</c:text-match></c:prop-filter>'),
      ),
      ['day.ics'],
    )
    assert.deepEqual(
      await hits(
        f as never,
        inEvent(
          '<c:prop-filter name="ATTENDEE"><c:param-filter name="DELEGATED-TO"><c:text-match>b@x.test</c:text-match></c:param-filter></c:prop-filter>',
        ),
      ),
      ['day.ics'],
    )
    assert.deepEqual(
      await hits(
        f as never,
        inEvent(
          '<c:prop-filter name="DTSTAMP"><c:time-range start="20260101T000000Z" end="20260101T000100Z"/></c:prop-filter>',
        ),
      ),
      ['day.ics'],
    )
    assert.deepEqual(await hits(f as never, '<c:comp-filter name="VCALENDAR"><c:is-not-defined/></c:comp-filter>'), [])
    const todo = await f.multistatus(
      'REPORT',
      `${CALS}/default/`,
      `<c:calendar-multiget ${NS}><d:prop><c:calendar-data/></d:prop><d:href>${CALS}/default/t.ics</d:href></c:calendar-multiget>`,
      { 'caldav-timezones': 'T' },
    )
    assert.match(text(todo, '{urn:ietf:params:xml:ns:caldav}calendar-data'), /SUMMARY:Someday/)
  })

  it('keeps a VTIMEZONE the object defines, and leaves components without a name out of a selection', async () => {
    const f = davFixture()
    const own = vevent(
      'own',
      ['DTSTART;TZID=My Zone:20260310T090000', 'SUMMARY:Own'],
      [
        'BEGIN:VTIMEZONE',
        'TZID:My Zone',
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        'TZOFFSETFROM:+0100',
        'TZOFFSETTO:+0100',
        'END:STANDARD',
        'END:VTIMEZONE',
      ],
    )
    await f.request('PUT', `${CALS}/default/own.ics`, { body: own })
    const get = async (data: string) =>
      text(
        await f.multistatus(
          'REPORT',
          `${CALS}/default/`,
          `<c:calendar-multiget ${NS}><d:prop>${data}</d:prop><d:href>${CALS}/default/own.ics</d:href></c:calendar-multiget>`,
          { 'caldav-timezones': 'T' },
        ),
        '{urn:ietf:params:xml:ns:caldav}calendar-data',
      )
    assert.equal((await get('<c:calendar-data/>')).match(/BEGIN:VTIMEZONE/g)?.length, 1)
    const sel = await get(
      '<c:calendar-data><c:comp name="VCALENDAR"><c:prop/><c:comp/><c:comp name="VEVENT"><c:allprop/></c:comp></c:comp></c:calendar-data>',
    )
    assert.match(sel, /^BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:own/)
  })

  it('counts only events and free-busy objects in free-busy', async () => {
    const f = davFixture()
    await f.request('PUT', `${CALS}/default/t.ics`, {
      body: vtodo('t', ['DTSTART:20260310T090000Z', 'DUE:20260310T100000Z']),
    })
    const body = await (
      await f.request('REPORT', `${CALS}/default/`, {
        body: `<c:free-busy-query ${NS}><c:time-range start="20260310T000000Z" end="20260311T000000Z"/></c:free-busy-query>`,
      })
    ).text()
    assert.doesNotMatch(body, /FREEBUSY[;:]/)
    assert.equal(
      (
        await f.request('REPORT', `${CALS}/default/`, {
          body: `<c:free-busy-query ${NS}><c:time-range/></c:free-busy-query>`,
        })
      ).status,
      400,
    )
  })
})

describe('recurrences with the expander', () => {
  const weekly = vevent('weekly', [
    'DTSTART;TZID=Europe/Berlin:20260302T090000',
    'DURATION:PT1H',
    'RRULE:FREQ=WEEKLY;COUNT=10',
    'SUMMARY:Weekly',
  ])
  const moved = vevent(
    'moved',
    ['DTSTART:20260302T120000Z', 'DTEND:20260302T130000Z', 'RRULE:FREQ=DAILY;COUNT=5', 'SUMMARY:Daily'],
    [],
  ).replace(
    'END:VCALENDAR',
    [
      'BEGIN:VEVENT',
      'UID:moved',
      'DTSTAMP:20260101T000000Z',
      'RECURRENCE-ID:20260304T120000Z',
      'DTSTART:20260304T150000Z',
      'DTEND:20260304T160000Z',
      'SUMMARY:Moved',
      'STATUS:TENTATIVE',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
  )
  const allday = vevent('allday', [
    'DTSTART;VALUE=DATE:20260310',
    'DTEND;VALUE=DATE:20260311',
    'RRULE:FREQ=YEARLY',
    'SUMMARY:Birthday',
  ])

  async function cal(config: Record<string, unknown> = {}) {
    const f = davFixture({ expander: recurrenceExpander, config })
    for (const [name, body] of [
      ['weekly.ics', weekly],
      ['moved.ics', moved],
      ['allday.ics', allday],
    ] as const)
      assert.equal((await f.request('PUT', `${CALS}/default/${name}`, { body })).status, 201, name)
    return f
  }
  const range = (s: string, e: string) => inEvent(`<c:time-range start="${s}" end="${e}"/>`)
  const expandData = (s: string, e: string) => `<c:calendar-data><c:expand start="${s}" end="${e}"/></c:calendar-data>`

  it('matches the instances, in the index window and beyond it', async () => {
    const f = await cal()
    // an override answers for its own instance only, the master for the rest
    const changed = (s: string, e: string) =>
      inEvent(
        `<c:time-range start="${s}" end="${e}"/><c:prop-filter name="SUMMARY"><c:text-match>moved</c:text-match></c:prop-filter>`,
      )
    assert.deepEqual(await hits(f as never, changed('20260303T120000Z', '20260303T130000Z')), [])
    assert.deepEqual(await hits(f as never, changed('20260304T150000Z', '20260304T160000Z')), ['moved.ics'])
    assert.deepEqual(await hits(f as never, range('20260316T080000Z', '20260316T081000Z')), ['weekly.ics'])
    assert.deepEqual(await hits(f as never, range('20260317T080000Z', '20260317T081000Z')), [])
    assert.deepEqual(await hits(f as never, range('20260304T120000Z', '20260304T130000Z')), [])
    assert.deepEqual(await hits(f as never, range('20260304T150000Z', '20260304T153000Z')), ['moved.ics'])
    assert.deepEqual(await hits(f as never, range('20400310T000000Z', '20400311T000000Z')), ['allday.ics'])
    assert.deepEqual(await hits(f as never, range('20400312T000000Z', '20400313T000000Z')), [])
  })

  it('an override answers for its own instance beyond the index window too', async () => {
    const f = davFixture({ expander: recurrenceExpander, now: () => Date.UTC(2031, 0, 1) })
    assert.equal((await f.request('PUT', `${CALS}/default/moved.ics`, { body: moved })).status, 201)
    const changed = (s: string, e: string) =>
      inEvent(
        `<c:time-range start="${s}" end="${e}"/><c:prop-filter name="SUMMARY"><c:text-match>moved</c:text-match></c:prop-filter>`,
      )
    assert.deepEqual(await hits(f as never, changed('20260303T120000Z', '20260303T130000Z')), [])
    assert.deepEqual(await hits(f as never, changed('20260304T150000Z', '20260304T160000Z')), ['moved.ics'])
    assert.deepEqual(await hits(f as never, range('20260304T120000Z', '20260304T130000Z')), [])
    assert.deepEqual(await hits(f as never, range('20260304T150000Z', '20260304T153000Z')), ['moved.ics'])
  })

  it('a VALARM time-range beyond the index window answers from the expanded instances', async () => {
    let now = Date.UTC(2026, 0, 1)
    const f = davFixture({ expander: recurrenceExpander, now: () => now })
    const alarmed = vevent('alarmed', [
      'DTSTART:20260302T090000Z',
      'DTEND:20260302T100000Z',
      'RRULE:FREQ=WEEKLY',
      'SUMMARY:Weekly',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:x',
      'TRIGGER:-PT15M',
      'END:VALARM',
    ])
    const far = vevent('far-alarm', [
      'DTSTART:20310304T090000Z',
      'DTEND:20310304T100000Z',
      'SUMMARY:Far',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:x',
      'TRIGGER:-PT1H',
      'END:VALARM',
    ])
    for (const [name, body] of [
      ['alarmed.ics', alarmed],
      ['far-alarm.ics', far],
    ] as const)
      assert.equal((await f.request('PUT', `${CALS}/default/${name}`, { body })).status, 201, name)
    now = Date.UTC(2031, 0, 1)
    const alarm = (s: string, e: string) =>
      inEvent(`<c:comp-filter name="VALARM"><c:time-range start="${s}" end="${e}"/></c:comp-filter>`)
    // the weekly instance of 2031-03-03 (a Monday) triggers at 08:45; the one-off one at 08:00 the day after
    assert.deepEqual(await hits(f, alarm('20310303T084500Z', '20310303T090000Z')), ['alarmed.ics'])
    assert.deepEqual(await hits(f, alarm('20310304T080000Z', '20310304T080100Z')), ['far-alarm.ics'])
    assert.deepEqual(await hits(f, alarm('20310303T084400Z', '20310303T084500Z')), [])
    assert.deepEqual(await hits(f, alarm('20310303T090000Z', '20310303T090100Z')), [])
    assert.deepEqual(await hits(f, alarm('20310310T084500Z', '20310310T090000Z')), ['alarmed.ics'])
    // at the instance limit the object stays a candidate, as a VEVENT time-range does
    const limited = davFixture({
      expander: recurrenceExpander,
      now: () => now,
      config: { limits: { max_instances: '2' } },
    })
    assert.equal((await limited.request('PUT', `${CALS}/default/alarmed.ics`, { body: alarmed })).status, 201)
    assert.deepEqual(await hits(limited, alarm('20310301T000000Z', '20310401T000000Z')), ['alarmed.ics'])
  })

  it('expands instances into UTC components with RECURRENCE-IDs (RFC 4791 §9.6.5)', async () => {
    const f = await cal()
    const data = async (href: string, d: string) =>
      text(
        await f.multistatus(
          'REPORT',
          `${CALS}/default/`,
          `<c:calendar-multiget ${NS}><d:prop>${d}</d:prop><d:href>${CALS}/default/${href}</d:href></c:calendar-multiget>`,
        ),
        '{urn:ietf:params:xml:ns:caldav}calendar-data',
      )
    const w = await data('weekly.ics', expandData('20260309T000000Z', '20260317T000000Z'))
    assert.equal(w.match(/BEGIN:VEVENT/g)?.length, 2)
    assert.match(w, /DTSTART:20260309T080000Z\r\nDURATION:PT1H\r\nRECURRENCE-ID:20260309T080000Z/)
    assert.doesNotMatch(w, /RRULE|VTIMEZONE|TZID/)
    const firstWeek = await data('weekly.ics', expandData('20260302T000000Z', '20260303T000000Z'))
    assert.doesNotMatch(firstWeek, /RECURRENCE-ID/)
    const m = await data('moved.ics', expandData('20260304T000000Z', '20260305T000000Z'))
    assert.match(m, /DTSTART:20260304T150000Z/)
    assert.match(m, /RECURRENCE-ID:20260304T120000Z/)
    assert.match(m, /SUMMARY:Moved/)
    const a = await data('allday.ics', expandData('20270101T000000Z', '20280101T000000Z'))
    assert.match(a, /DTSTART;VALUE=DATE:20270310\r\nDTEND;VALUE=DATE:20270311\r\nRECURRENCE-ID;VALUE=DATE:20270310/)
    const limited = await data(
      'moved.ics',
      '<c:calendar-data><c:limit-recurrence-set start="20260305T000000Z" end="20260306T000000Z"/></c:calendar-data>',
    )
    assert.equal(limited.match(/BEGIN:VEVENT/g)?.length, 1)
    const kept = await data(
      'moved.ics',
      '<c:calendar-data><c:limit-recurrence-set start="20260304T000000Z" end="20260305T000000Z"/></c:calendar-data>',
    )
    assert.equal(kept.match(/BEGIN:VEVENT/g)?.length, 2)
  })

  it('expands floating and all-day times in the query time zone', async () => {
    const f = await cal()
    const q = (zone: string) =>
      `<c:calendar-query ${NS}><d:prop>${expandData('20260311T060000Z', '20260311T070000Z')}</d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:prop-filter name="SUMMARY"><c:text-match>birthday</c:text-match></c:prop-filter></c:comp-filter></c:comp-filter></c:filter>${zone}</c:calendar-query>`
    const la = text(
      await f.multistatus('REPORT', `${CALS}/default/`, q('<c:timezone-id>America/Los_Angeles</c:timezone-id>')),
      '{urn:ietf:params:xml:ns:caldav}calendar-data',
    )
    assert.match(la, /DTSTART;VALUE=DATE:20260310/)
    const utc = text(
      await f.multistatus('REPORT', `${CALS}/default/`, q('')),
      '{urn:ietf:params:xml:ns:caldav}calendar-data',
    )
    assert.doesNotMatch(utc, /BEGIN:VEVENT/)
  })

  it('answers 403 max-instances past the limit, and keeps such objects as query candidates', async () => {
    const f = await cal({ limits: { max_instances: '2' } })
    const res = await f.request('REPORT', `${CALS}/default/`, {
      body: `<c:calendar-multiget ${NS}><d:prop>${expandData('20260301T000000Z', '20260401T000000Z')}</d:prop><d:href>${CALS}/default/weekly.ics</d:href></c:calendar-multiget>`,
    })
    assert.equal(res.status, 403)
    assert.match(await res.text(), /max-instances/)
    assert.deepEqual(await hits(f as never, range('20400301T000000Z', '20400401T000000Z')), ['allday.ics'])
    const fb = await f.request('REPORT', `${CALS}/default/`, {
      body: `<c:free-busy-query ${NS}><c:time-range start="20350101T000000Z" end="20360101T000000Z"/></c:free-busy-query>`,
    })
    assert.equal(fb.status, 200)
    // beyond the window the free-busy expansion is capped the same way
    await f.request('PUT', `${CALS}/default/far.ics`, {
      body: vevent('far', ['DTSTART:20350105T090000Z', 'DTEND:20350105T100000Z', 'RRULE:FREQ=DAILY;COUNT=3']),
    })
    const capped = await f.request('REPORT', `${CALS}/default/`, {
      body: `<c:free-busy-query ${NS}><c:time-range start="20350105T000000Z" end="20350108T000000Z"/></c:free-busy-query>`,
    })
    assert.equal(capped.status, 403)
    assert.match(await capped.text(), /max-instances/)
  })

  it('computes free-busy over recurrences, in the window and beyond it', async () => {
    const f = await cal()
    const fb = async (s: string, e: string) =>
      (
        await (
          await f.request('REPORT', `${CALS}/default/`, {
            body: `<c:free-busy-query ${NS}><c:time-range start="${s}" end="${e}"/></c:free-busy-query>`,
          })
        ).text()
      ).replace(/\r\n /g, '')
    const week = await fb('20260302T000000Z', '20260306T000000Z')
    assert.match(
      week,
      /FREEBUSY;FBTYPE=BUSY:20260302T080000Z\/20260302T090000Z,20260302T120000Z\/20260302T130000Z,20260303T120000Z\/20260303T130000Z,20260305T120000Z\/20260305T130000Z/,
    )
    assert.match(week, /FREEBUSY;FBTYPE=BUSY-TENTATIVE:20260304T150000Z\/20260304T160000Z/)
    await f.request('PUT', `${CALS}/default/far.ics`, {
      body: vevent('far', [
        'DTSTART:20350105T090000Z',
        'DTEND:20350105T100000Z',
        'RRULE:FREQ=DAILY;COUNT=3',
        'TRANSP:OPAQUE',
      ]),
    })
    await f.request('PUT', `${CALS}/default/farfree.ics`, {
      body: vevent('farfree', ['DTSTART:20350105T120000Z', 'DTEND:20350105T130000Z', 'TRANSP:TRANSPARENT']),
    })
    await f.request('PUT', `${CALS}/default/farmaybe.ics`, {
      body: vevent('farmaybe', ['DTSTART:20350106T120000Z', 'DTEND:20350106T130000Z', 'STATUS:TENTATIVE']),
    })
    const far = await fb('20350105T000000Z', '20350107T000000Z')
    assert.match(far, /FREEBUSY;FBTYPE=BUSY:20350105T090000Z\/20350105T100000Z,20350106T090000Z\/20350106T100000Z\r\n/)
    assert.match(far, /FREEBUSY;FBTYPE=BUSY-TENTATIVE:20350106T120000Z\/20350106T130000Z/)
  })

  it('limits a VFREEBUSY to the periods in range (RFC 4791 §9.6.7)', async () => {
    const f = davFixture({ expander: recurrenceExpander })
    const vfb = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:x',
      'BEGIN:VFREEBUSY',
      'UID:fb',
      'DTSTAMP:20260101T000000Z',
      'DTSTART:20260301T000000Z',
      'DTEND:20260310T000000Z',
      'FREEBUSY:20260302T090000Z/20260302T100000Z,20260305T090000Z/20260305T100000Z',
      'FREEBUSY;FBTYPE=BUSY-TENTATIVE:20260308T090000Z/20260308T100000Z',
      'END:VFREEBUSY',
      'END:VCALENDAR',
      '',
    ].join('\r\n')
    await f.request('MKCALENDAR', `${CALS}/fb/`, {
      body: `<c:mkcalendar ${NS}><d:set><d:prop><c:supported-calendar-component-set><c:comp name="VFREEBUSY"/><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`,
    })
    assert.equal((await f.request('PUT', `${CALS}/fb/fb.ics`, { body: vfb })).status, 201)
    const d = text(
      await f.multistatus(
        'REPORT',
        `${CALS}/fb/`,
        `<c:calendar-multiget ${NS}><d:prop><c:calendar-data><c:limit-freebusy-set start="20260304T000000Z" end="20260306T000000Z"/></c:calendar-data></d:prop><d:href>${CALS}/fb/fb.ics</d:href></c:calendar-multiget>`,
      ),
      '{urn:ietf:params:xml:ns:caldav}calendar-data',
    )
    assert.match(d, /FREEBUSY:20260305T090000Z\/20260305T100000Z\r\n/)
    assert.doesNotMatch(d, /20260302T09|BUSY-TENTATIVE/)
    const busy = await (
      await f.request('REPORT', `${CALS}/fb/`, {
        body: `<c:free-busy-query ${NS}><c:time-range start="20260301T000000Z" end="20260310T000000Z"/></c:free-busy-query>`,
      })
    ).text()
    assert.match(
      busy.replace(/\r\n /g, ''),
      /FREEBUSY;FBTYPE=BUSY:20260302T090000Z\/20260302T100000Z,20260305T090000Z\/20260305T100000Z/,
    )
    assert.match(busy, /FREEBUSY;FBTYPE=BUSY-TENTATIVE:20260308T090000Z\/20260308T100000Z/)
    const unavailable = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:x',
      'BEGIN:VFREEBUSY',
      'UID:fb2',
      'DTSTAMP:20260101T000000Z',
      'FREEBUSY;FBTYPE=BUSY-UNAVAILABLE:20260303T090000Z/PT1H30M',
      'FREEBUSY;FBTYPE=FREE:20260303T120000Z/PT1H',
      'END:VFREEBUSY',
      'END:VCALENDAR',
      '',
    ].join('\r\n')
    assert.equal((await f.request('PUT', `${CALS}/fb/fb2.ics`, { body: unavailable })).status, 201)
    const more = await (
      await f.request('REPORT', `${CALS}/fb/`, {
        body: `<c:free-busy-query ${NS}><c:time-range start="20260303T000000Z" end="20260304T000000Z"/></c:free-busy-query>`,
      })
    ).text()
    assert.match(more, /FREEBUSY;FBTYPE=BUSY-UNAVAILABLE:20260303T090000Z\/20260303T103000Z/)
    assert.doesNotMatch(more, /20260303T120000Z/)
    const todo = vtodo('t', ['DTSTART:20260301T090000Z', 'RRULE:FREQ=DAILY;COUNT=3'])
    await f.request('PUT', `${CALS}/default/t.ics`, { body: todo })
    const e = text(
      await f.multistatus(
        'REPORT',
        `${CALS}/default/`,
        `<c:calendar-multiget ${NS}><d:prop>${expandData('20260301T000000Z', '20260310T000000Z')}</d:prop><d:href>${CALS}/default/t.ics</d:href></c:calendar-multiget>`,
      ),
      '{urn:ietf:params:xml:ns:caldav}calendar-data',
    )
    assert.match(e, /RRULE/)
  })
})
