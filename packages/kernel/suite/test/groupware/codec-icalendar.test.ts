import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { JCal } from '#groupware'
import { GroupwareError, parseICalendar, serializeICalendar } from '#groupware'
import { decodeText, foldLine, parseContentLine, unfoldBytes } from '../../src/groupware/codec/lines.ts'
import { crlf, dec, enc, ical, sameTree, vevent } from './support/codec.ts'

/** RFC 5545 and RFC 7265 examples, extracted from the RFC text (fixtures/rfc-corpus.json). */
const corpus = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures/rfc-corpus.json'), 'utf8'),
) as Record<string, string[]>

const unfold = (b: Uint8Array) => dec(b).replaceAll('\r\n ', '')
const reparse = (j: JCal) => parseICalendar(serializeICalendar(j))
const props = (bytes: Uint8Array) => (parseICalendar(bytes)[2][0] as JCal)[1]
const prop = (bytes: Uint8Array, name: string) => props(bytes).find((p) => p[0] === name)

const invalid = (f: () => unknown, reason: string) =>
  assert.throws(f, (e: unknown) => e instanceof GroupwareError && e.code === 'GW_INVALID_DATA' && e.reason === reason)

describe('content lines', () => {
  it('unfolds CRLF, LF and CR folds before decoding, so a fold inside a UTF-8 sequence survives', () => {
    const euro = enc('€')
    const bytes = new Uint8Array([
      ...enc('A:x'),
      euro[0] as number,
      0x0d,
      0x0a,
      0x20,
      euro[1] as number,
      euro[2] as number,
      0x0a,
      0x09,
      0x79,
      0x0d,
      0x20,
      0x7a,
    ])
    assert.equal(decodeText(unfoldBytes(bytes)), 'A:x€yz')
  })

  it('reads invalid UTF-8 as Windows-1252 and drops a BOM', () => {
    assert.equal(decodeText(new Uint8Array([0x41, 0xe9])), 'Aé')
    assert.equal(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x41])), 'A')
  })

  it('parses groups, quoted and listed parameters and RFC 6868 carets', () => {
    const l = parseContentLine('item1.X-A;P="a:b",c;Q=^^^n^\'^x;BARE:v:w', 3)
    assert.equal(l.group, 'item1')
    assert.equal(l.name, 'X-A')
    assert.deepEqual(l.params, [
      { name: 'p', values: ['a:b', 'c'] },
      { name: 'q', values: ['^\n"^x'] },
      { name: 'bare', values: [] },
    ])
    assert.equal(l.value, 'v:w')
  })

  for (const [raw, why] of [
    [':x', 'no name'],
    ['A;:x', 'empty parameter name'],
    ['A;P="x:y', 'unterminated quote'],
    ['A;P=x"y":z', 'quote inside a value'],
    ['A', 'no colon'],
    ['NOTE:a\x07b', 'a control character in a value (RFC 5545 §3.1, RFC 6350 §3.3)'],
    ['NOTE;X-P=a\x00b:c', 'a control character in a parameter value'],
    ['NOTE:a\x7fb', 'DEL in a value'],
  ] as const)
    it(`refuses ${why}`, () => invalid(() => parseContentLine(raw, 1), 'syntax'))

  it('reads a line with 100,000 parameters in linear time, merging repeated names in order', () => {
    const many = ';P=1'.repeat(100_000)
    assert.equal(parseContentLine(`X-A${many}:x`, 1).params.length, 100_000)
    const cal = parseICalendar(enc(`BEGIN:VCALENDAR\r\nX-A;P=a,b;Q=c;P=d${many}:x\r\nEND:VCALENDAR\r\n`))
    const merged = cal[1].find((x) => x[0] === 'x-a')
    const params = (merged as readonly unknown[])[1] as Record<string, string | string[]>
    const p = params.p as string[]
    assert.deepEqual([p.length, ...p.slice(0, 4)], [100_003, 'a', 'b', 'd', '1'])
    assert.equal(params.q, 'c')
  })

  it('accepts HTAB and C1 code points, which the grammars allow', () => {
    assert.equal(parseContentLine('NOTE:a\tb\u0085c', 1).value, 'a\tb\u0085c')
  })

  it('refuses to write a content line with a line break or control: a value cannot start a property', () => {
    const cal = (prop: unknown[], name = 'vevent') =>
      serializeICalendar(['vcalendar', [], [[name, [prop as never], []]]] as unknown as JCal)
    invalid(() => cal(['url', {}, 'uri', 'https://x.example/\r\nATTENDEE:mailto:eve@evil.example']), 'syntax')
    invalid(() => cal(['x-thing', {}, 'unknown', 'a\nb']), 'syntax')
    invalid(() => cal(['attendee', { cn: 'Eve\rX' }, 'cal-address', 'mailto:eve@x.example']), 'syntax')
    invalid(() => cal(['summary', {}, 'text', 'ok'], 'vevent\r\nMETHOD:CANCEL'), 'syntax')
    assert.match(dec(cal(['summary', {}, 'text', 'two\r\nlines'])), /^SUMMARY:two\\nlines\r$/m)
  })

  it('folds at 75 octets without splitting a UTF-8 sequence', () => {
    const line = `SUMMARY:${'é'.repeat(80)}`
    const folded = foldLine(line)
    const parts = folded.split('\r\n').filter((p) => p !== '')
    for (const p of parts) assert.ok(enc(p).length <= 75, p)
    assert.equal(decodeText(unfoldBytes(enc(folded))).trimEnd(), line)
    assert.equal(foldLine('A:b'), 'A:b\r\n')
  })
})

describe('iCalendar parse and serialise (RFC 5545, RFC 7265)', () => {
  it('refuses a property, parameter or component name that would change the structure it writes', () => {
    const syntax = (e: unknown) => e instanceof GroupwareError && e.reason === 'syntax'
    const withProp = (prop: JCal[1][number]): JCal => ['vcalendar', [], [['vevent', [prop], []]]]
    for (const name of ['end', 'BEGIN', 'x;y', 'x:y', 'x y', ''])
      assert.throws(() => serializeICalendar(withProp([name, {}, 'unknown', 'VEVENT'])), syntax, name)
    assert.throws(() => serializeICalendar(withProp(['x-a', { 'p:q': 'v' }, 'unknown', 'v'])), syntax)
    assert.throws(() => serializeICalendar(['vcalendar', [], [['x;y', [], []]]]), syntax)
    assert.throws(() => parseICalendar(ical('BEGIN:X Y', 'END:X Y')), syntax)
    assert.match(dec(serializeICalendar(withProp(['x-a', { 'x-p': 'v' }, 'unknown', 'v']))), /\r\nX-A;X-P=v:v\r\n/)
  })

  it('reads RFC 7265 Appendix B.1 as its jCal', () => {
    const src = crlf(
      'BEGIN:VCALENDAR\nCALSCALE:GREGORIAN\nPRODID:-//Example Inc.//Example Calendar//EN\nVERSION:2.0\nBEGIN:VEVENT\nDTSTAMP:20080205T191224Z\nDTSTART:20081006\nSUMMARY:Planning meeting\nUID:4088E990AD89CB3DBB484909\nEND:VEVENT\nEND:VCALENDAR',
    )
    assert.deepEqual(parseICalendar(enc(src)), [
      'vcalendar',
      [
        ['calscale', {}, 'text', 'GREGORIAN'],
        ['prodid', {}, 'text', '-//Example Inc.//Example Calendar//EN'],
        ['version', {}, 'text', '2.0'],
      ],
      [
        [
          'vevent',
          [
            ['dtstamp', {}, 'date-time', '2008-02-05T19:12:24Z'],
            ['dtstart', {}, 'date', '2008-10-06'],
            ['summary', {}, 'text', 'Planning meeting'],
            ['uid', {}, 'text', '4088E990AD89CB3DBB484909'],
          ],
          [],
        ],
      ],
    ])
  })

  it('reads RFC 7265 Appendix B.2 (errata: period as an array, the second RRULE as written)', () => {
    const src = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Example Corp.//Example Client//EN
BEGIN:VEVENT
DTSTAMP:20060206T001121Z
DTSTART;TZID=US/Eastern:20060102T120000
DURATION:PT1H
RRULE:FREQ=DAILY;COUNT=5
RDATE;TZID=US/Eastern;VALUE=PERIOD:20060102T150000/PT2H
SUMMARY:Event #2
DESCRIPTION:We are having a meeting all this week at 12 pm fo
 r one hour\\, with an additional meeting on the first day 2 h
 ours long.\\nPlease bring your own lunch for the 12 pm meetin
 gs.
UID:00959BC664CA650E933C892C@example.com
END:VEVENT
END:VCALENDAR`
    const ev = parseICalendar(enc(crlf(src)))[2][0] as JCal
    assert.deepEqual(ev[1], [
      ['dtstamp', {}, 'date-time', '2006-02-06T00:11:21Z'],
      ['dtstart', { tzid: 'US/Eastern' }, 'date-time', '2006-01-02T12:00:00'],
      ['duration', {}, 'duration', 'PT1H'],
      ['rrule', {}, 'recur', { freq: 'DAILY', count: 5 }],
      ['rdate', { tzid: 'US/Eastern' }, 'period', ['2006-01-02T15:00:00', 'PT2H']],
      ['summary', {}, 'text', 'Event #2'],
      [
        'description',
        {},
        'text',
        'We are having a meeting all this week at 12 pm for one hour, with an additional meeting on the first day 2 hours long.\nPlease bring your own lunch for the 12 pm meetings.',
      ],
      ['uid', {}, 'text', '00959BC664CA650E933C892C@example.com'],
    ])
  })

  for (const [i, src] of (corpus['rfc5545-calendars'] ?? []).entries())
    it(`round-trips RFC 5545 calendar example ${i + 1}`, () => {
      const j = parseICalendar(enc(crlf(src)))
      assert.ok(sameTree(reparse(j), j))
    })

  // RFC 5545 §3.8.5.2's RDATE example lacks a comma between 19970421 and 19970526.
  const errata = (line: string) => line.includes('19970421\n 19970526')
  const wrapped = [...(corpus['rfc5545-properties'] ?? []), ...(corpus['rfc5545-rrules'] ?? [])]
  for (const line of wrapped.filter((l) => !errata(l)))
    it(`round-trips ${line.split(/[;:\n]/)[0]} example ${JSON.stringify(line.slice(0, 50))}`, () => {
      const j = parseICalendar(vevent(...line.split('\n')))
      assert.ok(sameTree(reparse(j), j))
      const p = (j[2][0] as JCal)[1].at(-1)
      assert.notEqual(p?.[2], 'unknown', `${line} has a known value type`)
    })

  it('maps value types to jCal (RFC 7265 §3.6)', () => {
    const b = vevent(
      'DTSTART;VALUE=DATE:20240102',
      'X-T;VALUE=TIME:123000Z',
      'X-B;VALUE=BOOLEAN:true',
      'X-F;VALUE=FLOAT:-1.5',
      'PERCENT-COMPLETE:42',
      'TZOFFSETFROM:+013000',
      'GEO:1.5,-2',
      'REQUEST-STATUS:3.7;Invalid calendar user;ATTENDEE:\\;x',
      'RRULE:FREQ=yearly;BYMONTH=3L,4;BYDAY=-1su,2MO;BYSETPOS=1,-1;WKST=su;X-NAME=x;;UNTIL=20240101',
      'FREEBUSY:19970308T160000Z/PT3H,19970308T200000Z/19970308T210000Z',
      'X-U:raw\\,kept',
    )
    const ps = props(b)
    assert.deepEqual(ps.slice(2), [
      ['dtstart', {}, 'date', '2024-01-02'],
      ['x-t', {}, 'time', '12:30:00Z'],
      ['x-b', {}, 'boolean', true],
      ['x-f', {}, 'float', -1.5],
      ['percent-complete', {}, 'integer', 42],
      ['tzoffsetfrom', {}, 'utc-offset', '+01:30:00'],
      ['geo', {}, 'float', [1.5, -2]],
      ['request-status', {}, 'text', ['3.7', 'Invalid calendar user', 'ATTENDEE:;x']],
      [
        'rrule',
        {},
        'recur',
        {
          freq: 'YEARLY',
          bymonth: ['3L', 4],
          byday: ['-1SU', '2MO'],
          bysetpos: [1, -1],
          wkst: 'SU',
          'x-name': 'x',
          until: '2024-01-01',
        },
      ],
      ['freebusy', {}, 'period', ['1997-03-08T16:00:00Z', 'PT3H'], ['1997-03-08T20:00:00Z', '1997-03-08T21:00:00Z']],
      ['x-u', {}, 'unknown', 'raw\\,kept'],
    ])
    const out = unfold(serializeICalendar(parseICalendar(b)))
    for (const l of [
      'DTSTART;VALUE=DATE:20240102',
      'X-T;VALUE=TIME:123000Z',
      'X-B;VALUE=BOOLEAN:TRUE',
      'X-F;VALUE=FLOAT:-1.5',
      'GEO:1.5;-2',
      'TZOFFSETFROM:+013000',
      'X-U:raw\\,kept',
      'REQUEST-STATUS:3.7;Invalid calendar user;ATTENDEE:\\;x',
    ])
      assert.ok(out.includes(`${l}\r\n`), l)
    assert.match(out, /RRULE:FREQ=YEARLY;BYMONTH=3L,4;BYDAY=-1SU,2MO;BYSETPOS=1,-1;WKST=SU;X-NAME=x;UNTIL=20240101/)
  })

  it('escapes and unescapes TEXT, keeping unknown escapes and splitting only list properties', () => {
    const b = vevent('SUMMARY:a\\;b\\,c\\\\d\\Ne\\:f;g,h', 'CATEGORIES:a\\,b,c', 'DESCRIPTION:line\\', 'LOCATION:x\r')
    assert.deepEqual(prop(b, 'summary'), ['summary', {}, 'text', 'a;b,c\\d\ne\\:f;g,h'])
    assert.deepEqual(prop(b, 'categories'), ['categories', {}, 'text', 'a,b', 'c'])
    assert.deepEqual(prop(b, 'description'), ['description', {}, 'text', 'line\\'])
    const out = dec(serializeICalendar(parseICalendar(b)))
    assert.match(out, /SUMMARY:a\\;b\\,c\\\\d\\ne\\\\:f\\;g\\,h\r\n/)
    assert.match(out, /CATEGORIES:a\\,b,c\r\n/)
  })

  it('serialises jCal written by hand: CRLF text, exponent floats, integers', () => {
    const j: JCal = [
      'vcalendar',
      [['version', {}, 'text', '2.0']],
      [
        [
          'vevent',
          [
            ['description', {}, 'text', 'a\r\nb'],
            ['x-f', {}, 'float', 1e-7],
            ['priority', {}, 'integer', 2.9],
            [
              'attendee',
              { 'delegated-to': ['mailto:a@x', 'mailto:b@x'], cn: 'Doe, J "Q"' },
              'cal-address',
              'mailto:c@x',
            ],
            ['rrule', {}, 'recur', { until: '2024-01-01T00:00:00Z', freq: 'DAILY' }],
          ],
          [],
        ],
      ],
    ]
    const out = unfold(serializeICalendar(j))
    assert.match(out, /DESCRIPTION:a\\nb\r\n/)
    assert.match(out, /X-F;VALUE=FLOAT:0\.0000001\r\n/)
    assert.match(out, /PRIORITY:2\r\n/)
    assert.match(out, /ATTENDEE;DELEGATED-TO="mailto:a@x","mailto:b@x";CN="Doe, J \^'Q\^'":mailto:c@x\r\n/)
    assert.match(out, /RRULE:FREQ=DAILY;UNTIL=20240101T000000Z\r\n/)
  })

  it('tolerates client quirks: bare LF, lower-case names, no VERSION, date-only DTSTART, blank lines', () => {
    const j = parseICalendar(
      enc(
        'begin:vcalendar\nbegin:vevent\nuid:x\n\ndtstart:20240101\nexdate:20240102,20240103\nend:vevent\nend:vcalendar\n',
      ),
    )
    assert.deepEqual(j, [
      'vcalendar',
      [],
      [
        [
          'vevent',
          [
            ['uid', {}, 'text', 'x'],
            ['dtstart', {}, 'date', '2024-01-01'],
            ['exdate', {}, 'date', '2024-01-02', '2024-01-03'],
          ],
          [],
        ],
      ],
    ])
  })

  it('keeps a malformed value of a lenient property as unknown, and refuses one of a strict property', () => {
    assert.deepEqual(prop(vevent('CREATED:yesterday'), 'created'), ['created', {}, 'unknown', 'yesterday'])
    assert.deepEqual(prop(vevent('X-I;VALUE=INTEGER:1.5'), 'x-i'), ['x-i', {}, 'unknown', '1.5'])
    assert.deepEqual(prop(vevent('X-B;VALUE=BOOLEAN:maybe'), 'x-b'), ['x-b', {}, 'unknown', 'maybe'])
    assert.deepEqual(prop(vevent('X-T;VALUE=TIME:25'), 'x-t'), ['x-t', {}, 'unknown', '25'])
    assert.deepEqual(prop(vevent('GEO:1;2;3'), 'geo'), ['geo', {}, 'unknown', '1;2;3'])
    assert.deepEqual(prop(vevent('GEO:north;2'), 'geo'), ['geo', {}, 'unknown', 'north;2'])
    assert.deepEqual(prop(vevent('X-P;VALUE=PERIOD:20240101T000000Z'), 'x-p'), [
      'x-p',
      {},
      'unknown',
      '20240101T000000Z',
    ])
    invalid(() => parseICalendar(vevent('DTSTART:20241301T000000')), 'date')
    invalid(() => parseICalendar(vevent('DTSTART:20240230')), 'date')
    invalid(() => parseICalendar(vevent('DTSTART:20240101T250000')), 'date')
    invalid(() => parseICalendar(vevent('DURATION:P1X')), 'date')
    invalid(() => parseICalendar(vevent('DURATION:PT')), 'date')
    invalid(() => parseICalendar(vevent('TZOFFSETTO:+1')), 'date')
    for (const r of [
      'FREQ',
      'COUNT=1',
      'FREQ=DAILY;FREQ=DAILY',
      'FREQ=DAILY;UNTIL=soon',
      'FREQ=DAILY;BYDAY=XX',
      'FREQ=DAILY;BYHOUR=a',
      'FREQ=DAILY;COUNT=1,2',
    ])
      invalid(() => parseICalendar(vevent(`RRULE:${r}`)), 'recurrence')
  })

  for (const [src, why] of [
    ['BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', 'two calendars'],
    ['UID:x\r\n', 'a property outside a component'],
    ['BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VCALENDAR\r\n', 'a mismatched END'],
    ['BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n', 'a missing END'],
    ['', 'no calendar'],
    ['BEGIN:VEVENT\r\nEND:VEVENT\r\n', 'a top-level VEVENT'],
    ['BEGIN:VCALENDAR\r\nitem1.X-A:b\r\nEND:VCALENDAR\r\n', 'a property group'],
  ] as const)
    it(`refuses ${why}`, () => invalid(() => parseICalendar(enc(src)), 'syntax'))

  it('round-trips multi-level nesting and keeps component order', () => {
    const b = ical('BEGIN:VTODO', 'UID:t', 'BEGIN:VALARM', 'TRIGGER:-PT5M', 'ACTION:AUDIO', 'END:VALARM', 'END:VTODO')
    const j = parseICalendar(b)
    assert.deepEqual(reparse(j), j)
    assert.equal(dec(serializeICalendar(j)), dec(b))
  })

  it('adds VALUE only when the type is not the default, and never for unknown', () => {
    const j: JCal = [
      'vcalendar',
      [
        ['x-a', {}, 'unknown', 'v'],
        ['url', {}, 'uri', 'http://x'],
        ['x-b', {}, 'text', 'q'],
      ],
      [],
    ]
    assert.equal(
      dec(serializeICalendar(j)),
      'BEGIN:VCALENDAR\r\nX-A:v\r\nURL:http://x\r\nX-B;VALUE=TEXT:q\r\nEND:VCALENDAR\r\n',
    )
  })
  it('refuses the RFC 5545 RDATE example erratum', () => {
    const line = wrapped.find(errata) as string
    invalid(() => parseICalendar(vevent(...line.split('\n'))), 'date')
  })

  it('reads an absolute TRIGGER written without VALUE=DATE-TIME (RFC 5545 §4 example)', () => {
    const b = ical(
      'BEGIN:VTODO',
      'UID:t',
      'BEGIN:VALARM',
      'ACTION:AUDIO',
      'TRIGGER:19980403T120000Z',
      'END:VALARM',
      'END:VTODO',
    )
    const alarm = ((parseICalendar(b)[2][0] as JCal)[2][0] as JCal)[1]
    assert.deepEqual(alarm[1], ['trigger', {}, 'date-time', '1998-04-03T12:00:00Z'])
  })
})
