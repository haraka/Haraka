import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { createMemoryKv } from 'haraka/ban'
import type { KeyValueStore } from 'haraka/core'
import { jmapPrincipalId, principalIdOf } from '../../../src/jmap/index.ts'
import { toLocal, toUtcDate, utcToZoned } from '../../../src/jmap/calendars/time.ts'
import { generateVapidKeys } from '../../../src/jmap/push/vapid.ts'
import { ALICE, BOB, type Harness, harness, type Json, only } from '../support.ts'
import { PushService } from './push-service.ts'

const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']
const A = ALICE.accountId
const vapid = { ...generateVapidKeys(), subject: 'mailto:ops@example.com' }
const ZONE = 'America/Toronto'

/** A whole second a little ahead, so a trigger is after the events that carry it are written. */
const soon = (ms = 2000) => toUtcDate(Math.ceil((Date.now() + ms) / 1000) * 1000)
const absolute = (when: string, extra: Json = {}) => ({
  '@type': 'Alert',
  action: 'display',
  trigger: { '@type': 'AbsoluteTrigger', when },
  ...extra,
})

interface World {
  h: Harness
  push: PushService
  claimed: string[]
  call(calls: unknown[][], token?: string): Promise<Json[]>
  /** A verified PushSubscription for `token`'s user; `types` as given (undefined: all). */
  subscribe(path: string, types?: string[] | null, token?: string): Promise<string>
  /** The payloads pushed to `path` after its verification. */
  alerts(path: string): Json[]
  /** Creates events in the user's first calendar. */
  events(create: Record<string, Json>, token?: string, account?: string): Promise<Record<string, { id: string }>>
}

async function world(server: Json = {}): Promise<World> {
  const push = await PushService.start()
  const mem = createMemoryKv()
  const claimed: string[] = []
  const kv: KeyValueStore = {
    ...mem,
    incr: (key, by, write, signal) => {
      claimed.push(key)
      return mem.incr(key, by, write, signal)
    },
  }
  const h = await harness({
    server: {
      vapid,
      allowHttpPush: true,
      pushAllow: ['127.0.0.0/8'],
      kv: () => kv,
      alertStartJitterMs: 0,
      alertCatchUpMs: 0,
      ...server,
    },
  })
  const call = async (calls: unknown[][], token = 'alice-token') => h.call(calls, { using: USING, token })
  const originalClose = h.close
  h.close = async () => {
    await originalClose()
    await push.close()
    mem.close()
  }
  return {
    h,
    push,
    claimed,
    call,
    async subscribe(path, types, token = 'alice-token') {
      const sub = push.subscribe(path, { applicationServerKey: vapid.publicKey })
      const made = only(
        await call(
          [
            [
              'PushSubscription/set',
              {
                create: {
                  p: { deviceClientId: path, url: sub.url, keys: sub.keys, ...(types === undefined ? {} : { types }) },
                },
              },
              'p',
            ],
          ],
          token,
        ),
      )
      const id = made.created.p.id as string
      const verification = JSON.parse((await waitFor(() => push.received.find((r) => r.path === path), path)).payload)
      only(
        await call(
          [['PushSubscription/set', { update: { [id]: { verificationCode: verification.verificationCode } } }, 'u']],
          token,
        ),
      )
      return id
    },
    alerts: (path) =>
      push.received
        .filter((r) => r.path === path)
        .map((r) => JSON.parse(r.payload) as Json)
        .filter((p) => p['@type'] === 'CalendarAlert'),
    async events(create, token = 'alice-token', account = A) {
      const [cal] = only(await call([['Calendar/get', { accountId: account }, 'c']], token)).list as { id: string }[]
      const res = only(
        await call(
          [
            [
              'CalendarEvent/set',
              {
                accountId: account,
                create: Object.fromEntries(
                  Object.entries(create).map(([k, v]) => [
                    k,
                    { calendarIds: { [(cal as { id: string }).id]: true }, ...v },
                  ]),
                ),
              },
              'e',
            ],
          ],
          token,
        ),
      )
      assert.deepEqual(res.notCreated ?? {}, {})
      return res.created
    },
  }
}

const settle = () => new Promise((r) => setTimeout(r, 400))

describe('calendar alerts as Web Push', () => {
  let w: World
  before(async () => {
    w = await world()
  })
  after(() => w.h.close())

  it('pushes one notification when an alert fires, with no live connection', async () => {
    await w.subscribe('/sub/phone', ['EmailDelivery', 'CalendarAlert'])
    assert.equal(w.h.jmap.stats().channels, 0)
    const startMs = Math.ceil((Date.now() + 10 * 60_000 + 2000) / 1000) * 1000
    const start = utcToZoned(startMs, ZONE)
    const made = await w.events({
      e: {
        title: 'Standup',
        description: 'secret agenda',
        start,
        timeZone: ZONE,
        participants: {
          me: {
            '@type': 'Participant',
            name: 'Alice',
            calendarAddress: 'mailto:alice@example.com',
            roles: { owner: true },
            participationStatus: 'accepted',
          },
          x: {
            '@type': 'Participant',
            name: 'Private Person',
            calendarAddress: 'mailto:x@example.org',
            roles: { attendee: true },
          },
        },
        alerts: { a1: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT10M' } } },
      },
    })
    const got = await waitFor(() => w.alerts('/sub/phone')[0], 'the alert push')
    await settle()
    assert.equal(w.alerts('/sub/phone').length, 1)
    assert.equal(w.push.received.at(-1)?.headers['content-encoding'], 'aes128gcm')
    assert.equal(got.title, 'Standup')
    assert.match(got.body, /^Starts in 10 minutes \(\d{1,2}:\d{2} [AP]M America\/Toronto\)$/)
    assert.equal(got.tag, `alert-${made.e?.id}-a1`)
    assert.equal(got.url, `#/calendar/day/${start.slice(0, 10)}`)
    assert.ok(!JSON.stringify(got).includes('secret') && !JSON.stringify(got).includes('Private'))
  })

  it('skips drafts, acknowledged alerts, cancelled events and events the user declined', async () => {
    const when = soon()
    const start = toLocal(Date.now() + 3_600_000)
    const mine = (status: string) => ({
      me: {
        '@type': 'Participant',
        name: 'Alice',
        calendarAddress: 'mailto:alice@example.com',
        roles: { attendee: true },
        participationStatus: status,
      },
      org: {
        '@type': 'Participant',
        name: 'Org',
        calendarAddress: 'mailto:org@example.org',
        roles: { owner: true },
        participationStatus: 'accepted',
      },
    })
    const base = { start, timeZone: 'Etc/UTC' }
    await w.events({
      ok: { ...base, title: 'control', alerts: { a: absolute(when) } },
      draft: { ...base, title: 'draft', isDraft: true, alerts: { a: absolute(when) } },
      acked: { ...base, title: 'acked', alerts: { a: absolute(when, { acknowledged: when }) } },
      cancelled: { ...base, title: 'cancelled', status: 'cancelled', alerts: { a: absolute(when) } },
      declined: { ...base, title: 'declined', participants: mine('declined'), alerts: { a: absolute(when) } },
      accepted: { ...base, title: 'accepted', participants: mine('accepted'), alerts: { a: absolute(when) } },
    })
    await waitFor(() => w.alerts('/sub/phone').length >= 3, 'the control and accepted alerts')
    await settle()
    assert.deepEqual(
      w
        .alerts('/sub/phone')
        .slice(1)
        .map((p) => p.title)
        .sort(),
      ['accepted', 'control'],
    )
  })

  it('fires once per occurrence of a recurring event', async () => {
    const base = Math.ceil((Date.now() + 10 * 60_000 + 2000) / 1000) * 1000
    const n = w.alerts('/sub/phone').length
    await w.events({
      r: {
        title: 'Series',
        start: toLocal(base),
        timeZone: 'Etc/UTC',
        recurrenceOverrides: {
          [toLocal(base + 2000)]: {},
          [toLocal(base + 4000)]: {},
        },
        alerts: { a: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT10M' } } },
      },
    })
    await waitFor(() => w.alerts('/sub/phone').length >= n + 3, 'an alert per occurrence', { timeoutMs: 15_000 })
    await settle()
    assert.equal(w.alerts('/sub/phone').length, n + 3)
  })

  it('says an all-day event is on today', async () => {
    const n = w.alerts('/sub/phone').length
    await w.events({
      d: {
        title: 'Holiday',
        start: `${toLocal(Date.now()).slice(0, 10)}T00:00:00`,
        duration: 'P1D',
        showWithoutTime: true,
        alerts: { a: absolute(soon()) },
      },
    })
    const got = await waitFor(() => w.alerts('/sub/phone')[n], 'the all-day alert')
    assert.equal(got.body, 'All day today')
  })

  it("pushes a shared calendar's event to the sharee for its own alert only", async () => {
    await w.subscribe('/sub/bob', undefined, 'bob-token')
    const n = w.alerts('/sub/phone').length
    const calendar = only(await w.call([['Calendar/set', { accountId: A, create: { c: { name: 'Team' } } }, 'c']]))
      .created.c.id
    only(
      await w.call([
        [
          'Calendar/set',
          {
            accountId: A,
            update: {
              [calendar]: {
                [`shareWith/${jmapPrincipalId(principalIdOf(BOB))}`]: { mayReadItems: true, mayUpdatePrivate: true },
              },
            },
          },
          's',
        ],
      ]),
    )
    const ev = only(
      await w.call([
        [
          'CalendarEvent/set',
          {
            accountId: A,
            create: {
              e: {
                calendarIds: { [calendar]: true },
                title: 'Shared',
                start: toLocal(Date.now() + 3_600_000),
                timeZone: 'Etc/UTC',
              },
            },
          },
          'e',
        ],
      ]),
    ).created.e.id
    await waitFor(
      async () => (await w.call([['Calendar/get', { accountId: A }, 'g']], 'bob-token'))[0]?.[0] === 'Calendar/get',
      'Bob to see the shared calendar',
    )
    const when = soon(3000)
    only(
      await w.call([
        ['CalendarEvent/set', { accountId: A, update: { [ev]: { alerts: { owners: absolute(when) } } } }, 's'],
      ]),
    )
    only(
      await w.call(
        [['CalendarEvent/set', { accountId: A, update: { [ev]: { alerts: { bobs: absolute(when) } } } }, 's']],
        'bob-token',
      ),
    )
    const got = await waitFor(() => w.alerts('/sub/bob')[0], "the sharee's alert")
    await waitFor(() => w.alerts('/sub/phone').length > n, "the owner's alert")
    await settle()
    assert.equal(w.alerts('/sub/bob').length, 1)
    assert.equal(got.tag, `alert-${ev}-bobs`)
    assert.equal(got.url, `#/account/${A}/calendar/day/${toLocal(Date.now() + 3_600_000).slice(0, 10)}`)
    assert.equal(w.alerts('/sub/phone').at(-1)?.tag, `alert-${ev}-owners`)
  })
})

describe('calendar alert subscriptions', () => {
  it('sends alerts to a subscription that lists the type or all types, not to one that does not, until it is updated', async () => {
    const w = await world()
    try {
      const mail = await w.subscribe('/sub/mail', ['EmailDelivery'])
      await w.subscribe('/sub/all')
      await w.events({
        one: {
          title: 'one',
          start: toLocal(Date.now() + 3_600_000),
          timeZone: 'Etc/UTC',
          alerts: { a: absolute(soon()) },
        },
      })
      await waitFor(() => w.alerts('/sub/all')[0], 'the alert for all types')
      await settle()
      assert.equal(w.alerts('/sub/mail').length, 0)
      only(
        await w.call([
          ['PushSubscription/set', { update: { [mail]: { types: ['EmailDelivery', 'CalendarAlert'] } } }, 'u'],
        ]),
      )
      await w.events({
        two: {
          title: 'two',
          start: toLocal(Date.now() + 3_600_000),
          timeZone: 'Etc/UTC',
          alerts: { a: absolute(soon()) },
        },
      })
      await waitFor(() => w.alerts('/sub/mail')[0], 'the alert after the update')
      await settle()
      assert.deepEqual(
        w.alerts('/sub/mail').map((p) => p.title),
        ['two'],
      )
      assert.deepEqual(
        w.alerts('/sub/all').map((p) => p.title),
        ['one', 'two'],
      )
    } finally {
      await w.h.close()
    }
  })

  it('sends each alert once without a shared kv, by the claims of its own process', async () => {
    const w = await world({ kv: undefined })
    try {
      await w.subscribe('/sub/phone', ['CalendarAlert'])
      await w.events({
        one: {
          title: 'one',
          start: toLocal(Date.now() + 3_600_000),
          timeZone: 'Etc/UTC',
          alerts: { a: absolute(soon()) },
        },
      })
      await waitFor(() => w.alerts('/sub/phone')[0], 'the alert')
      await settle()
      assert.equal(w.alerts('/sub/phone').length, 1)
    } finally {
      await w.h.close()
    }
  })

  it('watches no alerts without a subscription that wants them, and stops with the last one', async () => {
    const w = await world()
    try {
      const mail = await w.subscribe('/sub/mail', ['EmailDelivery'])
      const event = (title: string) =>
        w.events({
          [title]: {
            title,
            start: toLocal(Date.now() + 3_600_000),
            timeZone: 'Etc/UTC',
            alerts: { a: absolute(soon()) },
          },
        })
      await event('unwatched')
      await settle()
      await new Promise((r) => setTimeout(r, 2000))
      assert.equal(w.claimed.length, 0)
      const alerts = await w.subscribe('/sub/alerts', ['CalendarAlert'])
      await event('watched')
      await waitFor(() => w.alerts('/sub/alerts')[0], 'the alert')
      assert.equal(w.claimed.length, 1)
      only(await w.call([['PushSubscription/set', { destroy: [alerts, mail] }, 'd']]))
      await event('stopped')
      await new Promise((r) => setTimeout(r, 2500))
      assert.equal(w.claimed.length, 1)
    } finally {
      await w.h.close()
    }
  })
})

describe('calendar alerts after a restart', () => {
  it('sends the alerts of the last ten minutes once, not older ones, and not again after a restart', async () => {
    const w = await world({ alertCatchUpMs: 600_000 })
    try {
      const at = (minutesAgo: number) => toUtcDate(Date.now() - minutesAgo * 60_000)
      const start = toLocal(Date.now() + 3_600_000)
      await w.events({
        five: { title: 'five minutes ago', start, timeZone: 'Etc/UTC', alerts: { a: absolute(at(5)) } },
        thirty: { title: 'thirty minutes ago', start, timeZone: 'Etc/UTC', alerts: { a: absolute(at(30)) } },
      })
      await w.subscribe('/sub/phone', ['CalendarAlert'])
      await waitFor(() => w.alerts('/sub/phone')[0], 'the caught-up alert')
      await settle()
      assert.deepEqual(
        w.alerts('/sub/phone').map((p) => p.title),
        ['five minutes ago'],
      )
      await w.events({ soon: { title: 'soon', start, timeZone: 'Etc/UTC', alerts: { a: absolute(soon()) } } })
      await waitFor(() => w.alerts('/sub/phone').length === 2, 'the alert that fires while the server runs')

      await w.h.restart({ alertCatchUpMs: 600_000 })
      await w.events({ later: { title: 'later', start, timeZone: 'Etc/UTC', alerts: { a: absolute(soon(3000)) } } })
      await w.h.jmap.resumePush([ALICE])
      await waitFor(() => w.alerts('/sub/phone').length === 3, 'the alert after the restart')
      await settle()
      assert.deepEqual(
        w.alerts('/sub/phone').map((p) => p.title),
        ['five minutes ago', 'soon', 'later'],
      )
    } finally {
      await w.h.close()
    }
  })

  it('holds the first read of a watch back by the start jitter, so a restart does not read every account at once', async () => {
    const w = await world({ alertCatchUpMs: 600_000, alertStartJitterMs: 60_000 })
    try {
      await w.events({
        past: {
          title: 'past',
          start: toLocal(Date.now() + 3_600_000),
          timeZone: 'Etc/UTC',
          alerts: { a: absolute(toUtcDate(Date.now() - 60_000)) },
        },
      })
      await w.subscribe('/sub/phone', ['CalendarAlert'])
      await new Promise((r) => setTimeout(r, 1500))
      assert.equal(w.alerts('/sub/phone').length, 0)
      await w.h.restart({ alertStartJitterMs: 0 })
      await w.h.jmap.resumePush([ALICE])
      await waitFor(() => w.alerts('/sub/phone')[0], 'the alert once the watch reads')
    } finally {
      await w.h.close()
    }
  })

  it('opens the account of a user without a subscription only for the check', async () => {
    const w = await world()
    try {
      await w.h.jmap.resumePush([BOB])
      assert.equal(w.h.jmap.stats().accounts, 0)
    } finally {
      await w.h.close()
    }
  })
})

describe('calendar alert language', () => {
  const holiday = () => ({
    d: {
      title: 'Holiday',
      start: `${toLocal(Date.now()).slice(0, 10)}T00:00:00`,
      duration: 'P1D',
      showWithoutTime: true,
      alerts: { a: absolute(soon()) },
    },
  })

  it('writes the push in the language of the user the alert is for', async () => {
    const w = await world({ alertLanguage: async () => 'fr-CA' })
    try {
      await w.subscribe('/sub/phone')
      await w.events(holiday())
      const got = await waitFor(() => w.alerts('/sub/phone')[0], 'the alert push')
      assert.equal(got.body, 'Aujourd’hui, toute la journée')
    } finally {
      await w.h.close()
    }
  })

  it('still pushes, in English, when the language of the user cannot be read', async () => {
    const w = await world({
      alertLanguage: async () => {
        throw new Error('directory down')
      },
    })
    try {
      await w.subscribe('/sub/phone')
      await w.events(holiday())
      const got = await waitFor(() => w.alerts('/sub/phone')[0], 'the alert push')
      assert.equal(got.body, 'All day today')
    } finally {
      await w.h.close()
    }
  })
})
