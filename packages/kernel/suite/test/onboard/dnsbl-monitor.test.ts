import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_DNSBLS,
  type Dnsbl,
  type DnsblChange,
  DnsblMonitor,
  type DnsblState,
  type DnsblVerdict,
  sendingAddresses,
} from '../../src/onboard/index.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const ZEN = DEFAULT_DNSBLS[0] as Dnsbl
const SPAMCOP = DEFAULT_DNSBLS.find((l) => l.zone === 'bl.spamcop.net') as Dnsbl
const TIMEOUT: DnsblVerdict = {
  status: 'unknown',
  reason: 'no answer in time',
  text: { code: 'dnsbl.unchecked.timeout', params: {} },
}
const EMPTY: DnsblVerdict = {
  status: 'unknown',
  reason: 'an empty answer',
  text: { code: 'dnsbl.unchecked.empty', params: {} },
}
const LISTED: DnsblVerdict = { status: 'listed', answers: ['127.0.0.2'], meanings: ['SBL: a spam source'] }

/** Every answer is clean unless `answers` says otherwise (`<address> <zone>`). */
function setup(o: { addresses?: string[]; state?: DnsblState; failMail?: boolean } = {}) {
  let now = 10 * DAY
  let addresses = o.addresses ?? ['8.8.8.8']
  const answers = new Map<string, DnsblVerdict>()
  const asked: string[] = []
  const mails: (readonly DnsblChange[])[] = []
  const saved: DnsblState[] = []
  let failMail = o.failMail ?? false
  const logs: string[] = []
  const monitor = new DnsblMonitor({
    addresses: async () => sendingAddresses(addresses),
    lists: () => [ZEN, SPAMCOP],
    lookup: async (address, list) => {
      asked.push(`${address} ${list.zone}`)
      return answers.get(`${address} ${list.zone}`) ?? { status: 'clean' }
    },
    notify: async (changes) => {
      if (failMail) throw new Error('the queue is not running')
      mails.push(changes)
    },
    now: () => now,
    intervalMs: DAY,
    random: () => 0.5,
    persist: { load: async () => saved.at(-1) ?? o.state ?? null, save: async (s) => void saved.push(s) },
    log: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) } as never,
  })
  const signal = new AbortController().signal
  let started = false
  return {
    monitor,
    answers,
    asked,
    mails,
    saved,
    logs,
    signal,
    advance: (ms: number) => {
      now += ms
    },
    now: () => now,
    setAddresses: (a: string[]) => {
      addresses = a
    },
    setFailMail: (f: boolean) => {
      failMail = f
    },
    /** Runs every check due within a day; the first call schedules the first checks. */
    async day() {
      if (!started) {
        started = true
        await monitor.tick(signal)
      }
      now += DAY
      await monitor.tick(signal)
    },
  }
}

const changes = (mail: readonly DnsblChange[] | undefined) =>
  mail?.map((c) => `${c.address} ${c.list} ${c.listed ? 'listed' : 'delisted'}`)

test('first checks land in the second half of the jitter window, then once a day ± 10 %, each address on its own', async () => {
  const s = setup({ addresses: ['8.8.8.8', '2a00:1450::1'] })
  assert.equal(await s.monitor.tick(s.signal), 0.075 * DAY)
  assert.deepEqual(s.asked, [])
  s.advance(0.075 * DAY)
  assert.equal(await s.monitor.tick(s.signal), DAY)
  // IPv6 goes to ZEN only: SpamCop answers for IPv4
  assert.deepEqual(s.asked, ['8.8.8.8 zen.spamhaus.org', '8.8.8.8 bl.spamcop.net', '2a00:1450::1 zen.spamhaus.org'])
  s.advance(DAY - 1)
  await s.monitor.tick(s.signal)
  assert.equal(s.asked.length, 3)
  s.advance(1)
  await s.monitor.tick(s.signal)
  assert.equal(s.asked.length, 6)
})

test('nothing configured: nothing is asked, and the next look is one interval later', async () => {
  const s = setup({ addresses: ['10.0.0.1', '192.0.2.0/24'] })
  assert.equal(await s.monitor.tick(s.signal), DAY)
  assert.deepEqual(s.asked, [])
  assert.deepEqual((await s.monitor.view(s.signal)).results, [])
})

test('becoming listed sends exactly one mail; an unchanged listing none; the delisting one more', async () => {
  const s = setup()
  await s.day()
  assert.equal(s.mails.length, 0)
  s.answers.set('8.8.8.8 zen.spamhaus.org', LISTED)
  await s.day()
  assert.deepEqual(changes(s.mails[0]), ['8.8.8.8 zen.spamhaus.org listed'])
  assert.deepEqual(s.mails[0]?.[0]?.answers, ['127.0.0.2'])
  assert.equal(s.mails[0]?.[0]?.delist, 'https://check.spamhaus.org/')
  await s.day()
  await s.day()
  assert.equal(s.mails.length, 1)
  assert.equal((await s.monitor.alerting()).length, 1)
  s.answers.delete('8.8.8.8 zen.spamhaus.org')
  await s.day()
  assert.deepEqual(changes(s.mails[1]), ['8.8.8.8 zen.spamhaus.org delisted'])
  assert.equal(s.mails.length, 2)
  assert.equal((await s.monitor.alerting()).length, 0)
})

test('"could not check" keeps the last known state: no mail, and a listing stays on the to-do list', async () => {
  const s = setup()
  s.answers.set('8.8.8.8 zen.spamhaus.org', LISTED)
  await s.day()
  assert.equal(s.mails.length, 1)
  s.answers.set('8.8.8.8 zen.spamhaus.org', TIMEOUT)
  await s.day()
  assert.equal(s.mails.length, 1)
  assert.equal((await s.monitor.alerting()).length, 1)
  const row = (await s.monitor.view(s.signal)).results.find((r) => r.list === 'zen.spamhaus.org')
  assert.equal(row?.status, 'listed')
  assert.equal(row?.unchecked, 'no answer in time')
  s.answers.set('8.8.8.8 zen.spamhaus.org', LISTED)
  await s.day()
  assert.equal(s.mails.length, 1)
  // an address never answered for is neither listed nor clean
  const t = setup()
  t.answers.set('8.8.8.8 bl.spamcop.net', EMPTY)
  await t.day()
  const unknown = (await t.monitor.view(t.signal)).results.find((r) => r.list === 'bl.spamcop.net')
  assert.equal(unknown?.status, 'unknown')
  assert.equal((await t.monitor.alerting()).length, 0)
})

test('one mail per round names every change in it', async () => {
  const s = setup({ addresses: ['8.8.8.8', '9.9.9.9'] })
  s.answers.set('8.8.8.8 zen.spamhaus.org', LISTED)
  s.answers.set('9.9.9.9 bl.spamcop.net', LISTED)
  await s.day()
  assert.equal(s.mails.length, 1)
  assert.deepEqual(changes(s.mails[0]), ['8.8.8.8 zen.spamhaus.org listed', '9.9.9.9 bl.spamcop.net listed'])
})

test('a mute hides a listing from the to-do count and mails until it ends; another list still alerts', async () => {
  const s = setup()
  s.answers.set('8.8.8.8 zen.spamhaus.org', LISTED)
  await s.day()
  assert.equal(s.mails.length, 1)
  assert.equal(await s.monitor.mute('8.8.8.8', 'zen.spamhaus.org', DAY * 7), true)
  assert.equal((await s.monitor.alerting()).length, 0)
  const muted = (await s.monitor.view(s.signal)).results.find((r) => r.list === 'zen.spamhaus.org')
  assert.equal(muted?.status, 'listed')
  assert.equal(muted?.mutedUntil, s.now() + 7 * DAY)
  // delisted and listed again while muted: no mail
  s.answers.delete('8.8.8.8 zen.spamhaus.org')
  await s.day()
  s.answers.set('8.8.8.8 zen.spamhaus.org', LISTED)
  await s.day()
  assert.equal(s.mails.length, 1)
  s.answers.set('8.8.8.8 bl.spamcop.net', LISTED)
  await s.day()
  assert.deepEqual(changes(s.mails[1]), ['8.8.8.8 bl.spamcop.net listed'])
  assert.deepEqual(
    (await s.monitor.alerting()).map((r) => r.list),
    ['bl.spamcop.net'],
  )
  // delisted during the mute: the operators hear of it once the mute ends
  s.answers.delete('8.8.8.8 zen.spamhaus.org')
  await s.day()
  assert.equal(s.mails.length, 2)
  await s.day()
  await s.day()
  await s.day()
  assert.deepEqual(changes(s.mails[2]), ['8.8.8.8 zen.spamhaus.org delisted'])
  assert.deepEqual(
    (await s.monitor.view(s.signal)).results.find((r) => r.list === 'zen.spamhaus.org')?.mutedUntil,
    null,
  )
})

test('a mute that ends on a listing the operators were told of brings back the dot, not a mail', async () => {
  const s = setup()
  s.answers.set('8.8.8.8 zen.spamhaus.org', LISTED)
  await s.day()
  await s.monitor.mute('8.8.8.8', 'zen.spamhaus.org', DAY)
  assert.equal((await s.monitor.alerting()).length, 0)
  s.advance(DAY + 1)
  assert.equal((await s.monitor.alerting()).length, 1)
  await s.day()
  assert.equal(s.mails.length, 1)
})

test('only a checked pair can be muted; unmute ends a mute at once', async () => {
  const s = setup()
  s.answers.set('8.8.8.8 zen.spamhaus.org', LISTED)
  await s.day()
  assert.equal(await s.monitor.mute('9.9.9.9', 'zen.spamhaus.org', DAY), false)
  assert.equal(await s.monitor.mute('8.8.8.8', 'nope.example.net', DAY), false)
  await s.monitor.mute('8.8.8.8', 'zen.spamhaus.org', DAY)
  assert.equal(await s.monitor.unmute('8.8.8.8', 'zen.spamhaus.org'), true)
  assert.equal(await s.monitor.unmute('8.8.8.8', 'zen.spamhaus.org'), false)
  assert.equal((await s.monitor.alerting()).length, 1)
})

test('a failed mail is sent again on the next round', async () => {
  const s = setup({ failMail: true })
  s.answers.set('8.8.8.8 zen.spamhaus.org', LISTED)
  await s.day()
  assert.equal(s.mails.length, 0)
  assert.match(s.logs.join('\n'), /cannot mail the operators: the queue is not running/)
  s.setFailMail(false)
  await s.day()
  assert.deepEqual(changes(s.mails[0]), ['8.8.8.8 zen.spamhaus.org listed'])
})

test('state survives a restart: the next check is one interval after the last, and no mail repeats', async () => {
  const s = setup()
  s.answers.set('8.8.8.8 zen.spamhaus.org', LISTED)
  await s.day()
  await s.monitor.mute('8.8.8.8', 'bl.spamcop.net', DAY)
  const state = s.saved.at(-1) as DnsblState
  const r = setup({ state })
  r.advance(s.now() - r.now())
  assert.equal((await r.monitor.alerting()).length, 1)
  assert.equal(
    (await r.monitor.view(r.signal)).results.find((x) => x.list === 'bl.spamcop.net')?.mutedUntil,
    s.now() + DAY,
  )
  assert.equal(await r.monitor.tick(r.signal), DAY)
  r.answers.set('8.8.8.8 zen.spamhaus.org', LISTED)
  await r.day()
  assert.equal(r.mails.length, 0)
})

test('an address or list no longer configured drops out of the results and the to-do count', async () => {
  const s = setup({ addresses: ['8.8.8.8', '9.9.9.9'] })
  s.answers.set('9.9.9.9 zen.spamhaus.org', LISTED)
  await s.day()
  assert.equal((await s.monitor.alerting()).length, 1)
  s.setAddresses(['8.8.8.8'])
  await s.day()
  assert.equal((await s.monitor.alerting()).length, 0)
  assert.deepEqual([...new Set((await s.monitor.view(s.signal)).results.map((r) => r.address))], ['8.8.8.8'])
})

test('check now: every address at once, then refused for a minute; a second caller meanwhile shares the run', async () => {
  const s = setup({ addresses: ['8.8.8.8', '9.9.9.9'] })
  s.answers.set('9.9.9.9 bl.spamcop.net', LISTED)
  const [a, b] = await Promise.all([s.monitor.checkNow(s.signal), s.monitor.checkNow(s.signal)])
  assert.deepEqual(a, { ok: true })
  assert.deepEqual(b, { ok: true })
  assert.equal(s.asked.length, 4)
  assert.deepEqual(changes(s.mails[0]), ['9.9.9.9 bl.spamcop.net listed'])
  s.advance(30_000)
  assert.deepEqual(await s.monitor.checkNow(s.signal), { ok: false, retryAfterMs: 30_000 })
  s.advance(30_000)
  assert.deepEqual(await s.monitor.checkNow(s.signal), { ok: true })
  assert.equal(s.asked.length, 8)
  // the scheduled checks start over from the manual one
  assert.equal(await s.monitor.tick(s.signal), DAY)
})

test('the view: the addresses, what was skipped, the lists, and when the last check ran', async () => {
  const s = setup({ addresses: ['8.8.8.8', '10.0.0.1'] })
  const before = await s.monitor.view(s.signal)
  assert.equal(before.checkedAt, null)
  assert.deepEqual(before.addresses, ['8.8.8.8'])
  assert.deepEqual(before.skipped, [{ value: '10.0.0.1', reason: 'not public' }])
  assert.deepEqual(
    before.lists.map((l) => l.zone),
    ['zen.spamhaus.org', 'bl.spamcop.net'],
  )
  await s.monitor.checkNow(s.signal)
  const after = await s.monitor.view(s.signal)
  assert.equal(after.checkedAt, s.now())
  assert.deepEqual(
    after.results.map((r) => `${r.address} ${r.list} ${r.status}`),
    ['8.8.8.8 zen.spamhaus.org clean', '8.8.8.8 bl.spamcop.net clean'],
  )
})

test('a round whose addresses cannot be read is tried again one interval later', async () => {
  const logs: string[] = []
  const monitor = new DnsblMonitor({
    addresses: async () => {
      throw new Error('onboard.ini is unreadable')
    },
    lists: () => [ZEN],
    lookup: async () => ({ status: 'clean' }),
    notify: async () => {},
    now: () => 0,
    intervalMs: DAY,
    log: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) } as never,
  })
  assert.equal(await monitor.round(new AbortController().signal), DAY)
  assert.deepEqual(logs, ['dnsbl: cannot check the sending addresses: onboard.ini is unreadable'])
})

test('processes sharing the saved state see each other: a mute in one is honoured by the one that mails', async () => {
  let saved: DnsblState | null = null
  const mails: (readonly DnsblChange[])[] = []
  const answers = new Map<string, DnsblVerdict>([['8.8.8.8 zen.spamhaus.org', LISTED]])
  let now = DAY
  const make = () =>
    new DnsblMonitor({
      addresses: async () => sendingAddresses(['8.8.8.8']),
      lists: () => [ZEN],
      lookup: async (a, l) => answers.get(`${a} ${l.zone}`) ?? { status: 'clean' },
      notify: async (c) => void mails.push(c),
      now: () => now,
      intervalMs: DAY,
      persist: {
        load: async () => saved,
        save: async (s) => {
          saved = s
        },
      },
    })
  const scheduler = make()
  const web = make()
  const signal = new AbortController().signal
  await web.checkNow(signal)
  assert.equal(mails.length, 1)
  assert.equal((await scheduler.alerting()).length, 1)
  await web.mute('8.8.8.8', 'zen.spamhaus.org', 7 * DAY)
  answers.delete('8.8.8.8 zen.spamhaus.org')
  await scheduler.tick(signal)
  now += 2 * DAY
  await scheduler.tick(signal)
  assert.equal(mails.length, 1)
  assert.equal((await web.view(signal)).results[0]?.status, 'clean')
})
