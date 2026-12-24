import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createMemoryKv } from 'haraka/ban'
import { createLogger } from 'haraka/core'
import type { Locale } from 'haraka/i18n'
import { createScheduler } from '#dav'
import { groupwareParser } from '#groupware'
import { schedulingSender } from '../../src/jmap/service.ts'
import { memoryQueue } from '../deliver/support/memory-queue.ts'
import { decodeEncodedWords, parse } from '../mail-builder/support.ts'
import { ALICE, type Harness, harness, type Json, only } from '../jmap/support.ts'
import { davConfig } from './support.ts'

const NB = '\u00a0'
const subjectOf = (raw: Uint8Array) => decodeEncodedWords(parse(raw).header('Subject') as string)

const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']

describe('the language of the invitation a calendar sends', () => {
  const NOW = Date.UTC(2026, 0, 1, 0, 30)
  const A = ALICE.accountId
  const queue = memoryQueue()
  const kv = createMemoryKv({ now: () => NOW, monotonic: () => 0 })
  let organizer: Locale = 'en'
  let h: Harness
  let calendar: string
  const scheduler = createScheduler({
    groupware: () => h.groupware,
    directory: () => undefined,
    queue: () => queue,
    parser: groupwareParser,
    config: () => davConfig(),
    log: createLogger({ sinks: [] }, { scope: 'boot' }),
    me: 'test.example',
    now: () => NOW,
    kv: () => kv,
    language: async (account) => {
      assert.equal(account, A)
      return organizer
    },
  })
  const one = async (name: string, args: Json) =>
    only(await h.call([[name, { accountId: A, ...args }, 'c']], { using: USING }))
  before(async () => {
    h = await harness({
      server: {
        schedule: schedulingSender(
          () => scheduler,
          () => NOW,
        ),
      },
    })
    calendar = (await one('Calendar/get', {})).list[0].id
  })
  after(async () => {
    kv.close()
    await h.close()
  })

  let seq = 0
  /** Creates an event inviting one external attendee; returns the id and the mail the invitation became. */
  async function invite(extra: Json = {}, title: string | null = 'Planification') {
    const who = `guest${++seq}@remote.test`
    const before = (await queue.list({}, { limit: 100 })).items.length
    const created = (
      await one('CalendarEvent/set', {
        create: {
          p: {
            calendarIds: { [calendar]: true },
            ...(title === null ? {} : { title }),
            start: '2026-03-02T09:00:00',
            duration: 'PT1H',
            participants: {
              a: { '@type': 'Participant', calendarAddress: `mailto:${ALICE.emails[0]}`, roles: { owner: true } },
              b: { '@type': 'Participant', calendarAddress: `mailto:${who}`, roles: { attendee: true } },
            },
            ...extra,
          },
        },
        sendSchedulingMessages: true,
      })
    ).created.p
    return { id: created.id as string, mail: await lastMail(before) }
  }
  async function lastMail(before: number): Promise<Buffer> {
    const { items } = await queue.list({}, { limit: 100 })
    assert.equal(items.length, before + 1)
    const chunks: Uint8Array[] = []
    for await (const c of await queue.body((items.at(-1) as NonNullable<(typeof items)[number]>).id)) chunks.push(c)
    return Buffer.concat(chunks)
  }

  it('is the organizer’s language', async () => {
    organizer = 'en'
    const english = (await invite()).mail
    assert.equal(subjectOf(english), 'Invitation: Planification')
    assert.equal(parse(english).header('Content-Language'), 'en')
    organizer = 'fr-CA'
    const french = (await invite()).mail
    assert.equal(subjectOf(french), `Invitation${NB}: Planification`)
    assert.equal(parse(french).header('Content-Language'), 'fr-CA')
  })

  it('says “(sans titre)” for an event without a title, in the organizer’s language', async () => {
    organizer = 'fr-CA'
    assert.equal(subjectOf((await invite({}, null)).mail), `Invitation${NB}: (sans titre)`)
    organizer = 'en'
    assert.equal(subjectOf((await invite({}, null)).mail), 'Invitation: (no title)')
  })

  it('is the booking’s language for a booking event, whoever the organizer is', async () => {
    organizer = 'en'
    const french = (await invite({ 'harakamail.com:booking': { page: 'p1', language: 'fr-CA' } })).mail
    assert.equal(subjectOf(french), `Invitation${NB}: Planification`)
    assert.equal(parse(french).header('Content-Language'), 'fr-CA')
    organizer = 'fr-CA'
    const english = (await invite({ 'harakamail.com:booking': { page: 'p1', language: 'en' } })).mail
    assert.equal(subjectOf(english), 'Invitation: Planification')
    assert.equal(parse(english).header('Content-Language'), 'en')
  })

  it('is the organizer’s for a booking that names no language', async () => {
    organizer = 'fr-CA'
    assert.equal(
      subjectOf((await invite({ 'harakamail.com:booking': { page: 'p1' } })).mail),
      `Invitation${NB}: Planification`,
    )
    assert.equal(
      subjectOf((await invite({ 'harakamail.com:booking': { page: 'p1', language: 'de' } })).mail),
      `Invitation${NB}: Planification`,
    )
  })

  it('cancels in the organizer’s language', async () => {
    organizer = 'fr-CA'
    const { id } = await invite()
    const before = (await queue.list({}, { limit: 100 })).items.length
    await one('CalendarEvent/set', { destroy: [id], sendSchedulingMessages: true })
    const cancelled = await lastMail(before)
    assert.equal(subjectOf(cancelled), `Annulé${NB}: Planification`)
    assert.equal(parse(cancelled).header('Content-Language'), 'fr-CA')
  })
})
