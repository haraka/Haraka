import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { JSCalendarEvent } from '@haraka/groupware'
import { fromJSCalendar, parseICalendar, serializeICalendar, toJSCalendar } from '@haraka/groupware'
import { contains, crlf, enc, exampleJSON, type Obj } from './support/codec.ts'

/**
 * The conversion examples of draft-ietf-calext-jscalendar-icalendar-31 (§1.3 notation), extracted from the draft text
 * (fixtures/rfc-corpus.json). Each example applies in both directions: iCalendar → JSCalendar must contain what the
 * example shows, and JSCalendar → iCalendar → JSCalendar must keep it.
 */
const corpus = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures/rfc-corpus.json'), 'utf8')) as {
  'jscalendar-icalendar-31': { figure: number; icalendar: string; jscalendar: string }[]
}

/** §1.3.1: implicit VCALENDAR/VEVENT, "..." for omitted content, mandatory properties filled in. */
function exampleICalendar(text: string): Uint8Array {
  const lines = text.split('\n').filter((l) => l.trim() !== '...')
  const top = lines.find((l) => l.startsWith('BEGIN:'))
  let body = lines
  if (!lines.some((l) => l === 'BEGIN:VCALENDAR')) {
    const wrapEvent = !top || !['BEGIN:VEVENT', 'BEGIN:VTIMEZONE'].includes(top)
    body = ['BEGIN:VCALENDAR', ...(wrapEvent ? ['BEGIN:VEVENT', ...lines, 'END:VEVENT'] : lines), 'END:VCALENDAR']
  }
  if (!body.includes('BEGIN:VEVENT')) body = [...body.slice(0, -1), 'BEGIN:VEVENT', 'END:VEVENT', ...body.slice(-1)]
  const out: string[] = []
  const stack: string[] = []
  const filled = (name: string) => {
    const at = out.lastIndexOf(`BEGIN:${name}`)
    const has = (p: string) => out.slice(at).some((l) => l.startsWith(`${p}:`) || l.startsWith(`${p};`))
    if (name === 'VEVENT') {
      if (!has('UID')) out.push('UID:CC0A494A-6E07-4827-8294-0752DD1ECFA4')
      if (!has('DTSTAMP')) out.push('DTSTAMP:20060102T030405Z')
      if (!has('DTSTART') && !has('RECURRENCE-ID')) out.push('DTSTART:20060102T030405Z')
    }
    if (name === 'VALARM' && !has('TRIGGER')) out.push('TRIGGER:-PT15M')
  }
  for (const l of body) {
    if (l.startsWith('BEGIN:')) stack.push(l.slice(6))
    if (l.startsWith('END:')) {
      while (stack.length > 0 && stack.at(-1) !== l.slice(4)) {
        const open = stack.pop() as string
        filled(open)
        out.push(`END:${open}`)
      }
      filled(l.slice(4))
      stack.pop()
    }
    out.push(l)
  }
  while (stack.length > 0) {
    const open = stack.pop() as string
    filled(open)
    out.push(`END:${open}`)
  }
  return enc(crlf(out.join('\n')))
}

const entriesOf = (expected: Obj): Obj[] => (expected['@type'] === 'Group' ? (expected.entries as Obj[]) : [expected])

/**
 * Figures whose round trip differs on purpose, with the reason. The iCalendar →
 * JSCalendar direction has no deviations.
 */
const DEVIATIONS: Readonly<Record<number, string>> = {
  21: 'a VALARM without UID gets UID set to its alert id, so the id survives later conversions',
}

/** Group-only examples: `toJSCalendar` returns the events, so VCALENDAR-level properties have no JSON form here. */
const groupOnly = (expected: Obj) => expected['@type'] === 'Group' && !Array.isArray(expected.entries)

describe('draft-ietf-calext-jscalendar-icalendar-31 conversion examples', () => {
  for (const ex of corpus['jscalendar-icalendar-31']) {
    const deviation = DEVIATIONS[ex.figure]
    it(`Figure ${ex.figure}${deviation ? ` (deviation: ${deviation})` : ''}`, () => {
      const expected = exampleJSON(ex.jscalendar)
      if (groupOnly(expected)) return
      const { events } = toJSCalendar(parseICalendar(exampleICalendar(ex.icalendar)))
      const again = toJSCalendar(parseICalendar(serializeICalendar(fromJSCalendar(events)))).events
      for (const [label, got] of [
        ['iCalendar → JSCalendar', events],
        ['round trip', again],
      ] as const) {
        const wanted = entriesOf(expected)
        const diffs = wanted.map((w, i) => contains(w, (got as JSCalendarEvent[])[i] ?? {}, ''))
        const diff = diffs.find((d) => d !== null) ?? null
        if (deviation && label === 'round trip')
          assert.notEqual(diff, null, `${label}: the deviation no longer applies`)
        else assert.equal(diff, null, `${label}: ${diff}\n${JSON.stringify(got, null, 1)}`)
      }
    })
  }
})
