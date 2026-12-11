import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseICalendar, parseVCard, serializeVCard, toJSCalendar } from '#groupware'
import { jcalParams } from '../../src/groupware/codec/icalendar.ts'
import { encodeCaret } from '../../src/groupware/codec/lines.ts'
import { vtimezone } from '../../src/groupware/codec/vtimezone.ts'
import { dec, vcard, vevent } from './support/codec.ts'

// The property tests reach these branches only for some seeds; the 100% gate must not depend on the seed.
describe('codec examples beside the property tests', () => {
  it('reads a bare VALUE parameter as an empty value type', () => {
    assert.deepEqual(jcalParams([{ name: 'value', values: [] }]), { params: {}, valueType: '' })
  })

  it('caret-encodes a newline, a quote and a caret (RFC 6868)', () => {
    assert.equal(encodeCaret('a\n"b^'), "a^n^'b^^")
  })

  it('maps TRANSP:OPAQUE to a busy event', () => {
    const [ev] = toJSCalendar(parseICalendar(vevent('DTSTART:20240601T100000Z', 'TRANSP:OPAQUE'))).events
    assert.equal(ev?.freeBusyStatus, 'busy')
  })

  it('names 4.0 date-and-or-time and timestamp values DATE or DATE-TIME for vCard 3.0', () => {
    const doc = parseVCard(
      vcard('4.0', 'FN:a', 'X-D;VALUE=date-and-or-time:19960415', 'X-T;VALUE=timestamp:19951031T222710Z'),
    )
    const v3 = dec(serializeVCard(doc, '3.0'))
    assert.match(v3, /\r\nX-D;VALUE=date:1996-04-15\r\n/)
    assert.match(v3, /\r\nX-T;VALUE=date-time:1995-10-31T22:27:10Z\r\n/)
  })

  it('writes irregular transitions one by one, then the yearly rule pair', () => {
    const zone = vtimezone('America/New_York', Date.UTC(2000, 0, 1), Date.UTC(2030, 0, 1))
    const ruled = zone[2].map((c) => c[1].some((p) => p[0] === 'rrule'))
    assert.deepEqual(ruled.slice(-2), [true, true])
    assert.ok(ruled.slice(0, -2).length > 2 && ruled.slice(0, -2).every((r) => !r))
  })
})
