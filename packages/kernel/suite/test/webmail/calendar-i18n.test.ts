import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import { calendarText } from '../../src/webmail/cal/calendar.i18n.ts'
import {
  alertWhen,
  dateShort,
  dayFull,
  dayShort,
  fullDate,
  hourText,
  monthName,
  monthYear,
  timeText,
  weekdayName,
} from '../../src/webmail/cal/dates.ts'
import { alertChoices, formErrors, newForm, withoutVideoLine } from '../../src/webmail/cal/event-form.ts'
import { joinCall } from '../../src/webmail/cal/join.ts'
import type { Occurrence } from '../../src/webmail/cal/layout.ts'
import { describeRule, presets } from '../../src/webmail/cal/recurrence.ts'
import { statusWords } from '../../src/webmail/cal/rsvp.ts'
import { localMs } from '../../src/webmail/cal/time.ts'
import type { Calendar, CalendarEvent } from '../../src/webmail/cal/types.ts'
import { lengthWords, occurrenceLabel, searchHeading, titled, whenWords } from '../../src/webmail/cal/words.ts'
import { sortCalendars } from '../../src/webmail/state/calendar.ts'

const NB = '\u00a0'
const L = localMs
const label = (list: ReturnType<typeof presets>, id: string) => list.find(([p]) => p === id)?.[1]

const occurrence = (start: string, end: string, extra: Partial<Occurrence> = {}): Occurrence => ({
  id: 'E1',
  baseId: 'E1',
  event: { id: 'E1', title: 'Point', calendarIds: { C1: true }, start, duration: 'PT1H' } as CalendarEvent,
  calendarId: 'C1',
  start: L(start),
  end: L(end),
  allDay: false,
  recurring: false,
  ...extra,
})

describe('the calendar in fr-CA', () => {
  before(async () => {
    await loadCatalogs('fr-CA', ['webmail-calendar'])
    setLocale('fr-CA')
  })
  after(() => setLocale('en'))

  it('writes recurrence presets as whole sentences with the names of the language', () => {
    const tue = presets(L('2026-12-01T09:00'))
    assert.equal(label(tue, 'daily'), 'Chaque jour')
    assert.equal(label(tue, 'weekly'), 'Chaque semaine le mardi')
    assert.equal(label(tue, 'monthly'), 'Chaque mois le 1er')
    assert.equal(label(tue, 'monthlyNth'), 'Chaque mois le premier mardi')
    assert.equal(label(tue, 'yearly'), 'Chaque année le 1er décembre')
    const thu = presets(L('2026-12-24T09:00'))
    assert.equal(label(thu, 'monthly'), 'Chaque mois le 24')
    assert.equal(label(thu, 'monthlyNth'), 'Chaque mois le quatrième jeudi')
    assert.equal(label(thu, 'yearly'), 'Chaque année le 24 décembre')
    assert.equal(label(presets(L('2026-12-31T09:00')), 'monthlyLast'), 'Chaque mois le dernier jeudi')
  })

  it('describes a rule in the order of French, with a list that ends in et', () => {
    const tue = L('2026-12-01T09:00')
    const days = [
      { '@type': 'NDay', day: 'mo' },
      { '@type': 'NDay', day: 'we' },
      { '@type': 'NDay', day: 'fr' },
    ] as const
    assert.equal(
      describeRule({ frequency: 'weekly', interval: 2, byDay: [...days], count: 6 }, tue),
      'Toutes les 2 semaines le lundi, le mercredi et le vendredi, 6 fois',
    )
    assert.equal(describeRule({ frequency: 'weekly' }, tue), 'Chaque semaine')
    assert.equal(describeRule({ frequency: 'yearly', interval: 3, count: 1 }, tue), 'Tous les 3 ans, une fois')
    assert.equal(describeRule({ frequency: 'hourly', interval: 2 }, tue), 'Toutes les 2 heures')
    assert.equal(describeRule({ frequency: 'monthly' }, tue), 'Chaque mois le 1er')
    assert.equal(describeRule({ frequency: 'monthly', interval: 2 }, L('2026-12-24T09:00')), 'Tous les 2 mois le 24')
    assert.equal(
      describeRule({ frequency: 'monthly', byDay: [{ day: 'mo', nthOfPeriod: 9 }] }, tue),
      'Chaque mois le 9e lundi',
    )
    assert.equal(
      describeRule({ frequency: 'daily', until: '2026-12-10T23:59:59' }, tue),
      'Chaque jour, jusqu’au 2026-12-10',
    )
  })

  it('takes weekday and month names and clock times from Intl', () => {
    assert.equal(weekdayName(1), 'lundi')
    assert.equal(weekdayName(0, 'short'), 'dim.')
    assert.equal(monthName(2), 'mars')
    assert.equal(timeText(L('2026-12-07T09:00')), '9 h 00')
    assert.equal(timeText(L('2026-12-07T14:30')), '14 h 30')
    assert.equal(hourText(L('2026-12-07T09:00')), '9 h')
  })

  it('writes days, months and alert times with the names of the language', () => {
    const monday = L('2026-12-07T09:00')
    assert.equal(dayShort(monday), 'lun.')
    assert.equal(dayFull(monday), 'lundi 7 décembre')
    assert.equal(dateShort(monday), 'lun. 7 déc. 2026')
    assert.equal(fullDate(monday), 'lundi 7 décembre 2026')
    assert.equal(monthYear(monday), 'décembre 2026')
    assert.equal(weekdayName(1, 'narrow'), 'L')
    assert.equal(alertWhen(monday, false), 'lun. 7 déc., 9 h 00')
    assert.equal(alertWhen(monday, true), 'lun. 7 déc.')
  })

  it('uses one plural key per count: 0 and 1 are singular, 2 is plural', () => {
    assert.equal(calendarText.t('length.hours', { count: 0 }), '0 heure')
    assert.equal(calendarText.t('length.hours', { count: 1 }), '1 heure')
    assert.equal(calendarText.t('length.hours', { count: 2 }), '2 heures')
    assert.equal(lengthWords(90 * 60_000), '1 heure 30 minutes')
    assert.equal(lengthWords(2 * 86_400_000), '2 jours')
    const q = 'dîner'
    assert.equal(searchHeading(q, 0), `Aucun événement ne correspond à «${NB}dîner${NB}»`)
    assert.equal(searchHeading(q, 1), `1 événement correspond à «${NB}dîner${NB}»`)
    assert.equal(searchHeading(q, 2), `2 événements correspondent à «${NB}dîner${NB}»`)
    assert.equal(searchHeading(q, null), 'Recherche en cours…')
  })

  it('words the alerts and the form errors by count', () => {
    const choices = new Map(alertChoices())
    assert.equal(choices.get(0), 'Au début')
    assert.equal(choices.get(60), '1 heure avant')
    assert.equal(choices.get(120), '2 heures avant')
    assert.equal(choices.get(10080), '1 semaine avant')
    const form = { ...newForm(L('2026-12-07T09:00'), { calendarId: 'C1', zone: 'UTC' }) }
    assert.deepEqual(formErrors({ ...form, participants: 'nobody' }), [`Adresse courriel non valide${NB}: nobody`])
    assert.deepEqual(formErrors({ ...form, participants: 'a, b' }), [`Adresses courriel non valides${NB}: a, b`])
    assert.deepEqual(formErrors({ ...form, calendarId: '' }), ['Choisissez un calendrier'])
  })

  it('puts the day before the time in the labels of an occurrence, in French order', () => {
    const o = occurrence('2026-12-07T09:00', '2026-12-07T09:30')
    assert.equal(occurrenceLabel(o), 'Point, lundi 7 décembre, de 9 h 00 à 9 h 30')
    assert.equal(whenWords(o), 'lundi 7 décembre, de 9 h 00 à 9 h 30 (30 minutes)')
    assert.equal(
      whenWords(occurrence('2026-12-07T23:00', '2026-12-08T01:00')),
      'du lundi 7 décembre à 23 h 00 au mardi 8 décembre à 1 h 00 (2 heures)',
    )
    const day = occurrence('2026-12-07T00:00', '2026-12-08T00:00', { allDay: true })
    assert.equal(occurrenceLabel(day), 'Point, toute la journée')
    assert.equal(whenWords(day), 'lundi 7 décembre, toute la journée')
    const days = occurrence('2026-12-07T00:00', '2026-12-10T00:00', { allDay: true })
    assert.equal(whenWords(days), 'du lundi 7 décembre au mercredi 9 décembre')
    assert.equal(titled(''), '(Sans titre)')
    const cancelled = { ...o, event: { ...o.event, status: 'cancelled' } }
    assert.equal(occurrenceLabel(cancelled), 'Point, lundi 7 décembre, de 9 h 00 à 9 h 30, annulé')
  })

  it('names answers and calls in French; a provider keeps its own name', () => {
    assert.equal(statusWords('accepted'), 'Accepté')
    assert.equal(statusWords(undefined), 'Sans réponse')
    assert.equal(statusWords('x-custom'), 'x-custom')
    assert.equal(
      joinCall({ virtualLocations: { video: { uri: 'https://zoom.us/j/1' } } })?.label,
      'Se joindre à la réunion Zoom',
    )
    assert.equal(
      joinCall({ virtualLocations: { video: { uri: 'https://mail.test/j/1' } } })?.label,
      'Se joindre à l’appel vidéo',
    )
  })

  it('sorts calendar names with the rules of the language: cote, côte, coté, côté', () => {
    const names = ['côté', 'coté', 'cote', 'côte']
    const sorted = sortCalendars(names.map((name, i) => ({ id: String(i), name, sortOrder: 1 }) as Calendar))
    assert.deepEqual(
      sorted.map((c) => c.name),
      ['cote', 'côte', 'coté', 'côté'],
    )
    setLocale('en')
    try {
      assert.deepEqual(
        sortCalendars(names.map((name, i) => ({ id: String(i), name, sortOrder: 1 }) as Calendar)).map((c) => c.name),
        ['cote', 'coté', 'côte', 'côté'],
      )
    } finally {
      setLocale('fr-CA')
    }
  })

  it('follows a change of language at once: nothing is formatted once at load', () => {
    const at = L('2026-12-07T09:00')
    setLocale('en')
    const english = [timeText(at), weekdayName(1), presets(at)[3]?.[1]]
    setLocale('fr-CA')
    assert.deepEqual(
      [timeText(at), weekdayName(1), presets(at)[3]?.[1]],
      ['9 h 00', 'lundi', 'Chaque semaine le lundi'],
    )
    assert.notDeepEqual(english, ['9 h 00', 'lundi', 'Chaque semaine le lundi'])
  })
})

describe('the video line of a description is found by the call’s address', () => {
  const url = 'https://mail.test/book/ev/h/a.b.c'

  it('takes out the line whatever language its label is in', () => {
    assert.equal(withoutVideoLine(`Ordre du jour\n\nAppel vidéo${NB}: ${url}`, url), 'Ordre du jour')
    assert.equal(withoutVideoLine(`Appel vidéo${NB}: ${url}\n\nOrdre du jour`, url), 'Ordre du jour')
    assert.equal(withoutVideoLine(`Video call: ${url}`, url), '')
    assert.equal(withoutVideoLine(url, url), '')
    assert.equal(withoutVideoLine(`A\n\nVideo call: ${url}\n\nB`, url), 'A\n\nB')
  })

  it('leaves other lines, other addresses and an event without a call alone', () => {
    const text = `Notes sur ${url} et la suite\n\nAnnulation${NB}: https://mail.test/x`
    assert.equal(withoutVideoLine(text, url), text)
    assert.equal(withoutVideoLine(`Video call: ${url}x`, url), `Video call: ${url}x`)
    assert.equal(withoutVideoLine(`Video call: ${url}`, undefined), `Video call: ${url}`)
    assert.equal(withoutVideoLine('Agenda', url), 'Agenda')
  })
})
