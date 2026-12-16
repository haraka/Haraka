import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { describe, test } from 'node:test'
import type { AuthThrottle } from 'haraka-suite/auth'
import { HarakaError, type KeyValueStore } from '#core'
import { assertLogIds } from '../../../../../tools/log-ids/index.ts'
import { banConfigDefaults, banConfigSchema } from '../../src/ban/config.ts'
import { createMemoryKv } from '../../src/ban/memory-kv.ts'
import { type AuthFailure, type BanServiceOptions, createBanService, formatDuration } from '../../src/ban/service.ts'
import { capturedLog, fakeClock } from './support.ts'

const MIN = 60_000
const HOUR = 60 * MIN

function setup(
  main: NonNullable<BanServiceOptions['config']>['main'] = {},
  kv?: KeyValueStore,
  accountExists?: BanServiceOptions['accountExists'],
) {
  const clock = fakeClock()
  const store = kv ?? createMemoryKv(clock)
  const { log, capture } = capturedLog()
  const ban = createBanService({ kv: store, log, clock, config: { main }, ...(accountExists ? { accountExists } : {}) })
  const fail = (ip: string, username = '', n = 1) => {
    const event: AuthFailure = { ip, username, protocol: 'smtp', reason: 'bad password', at: clock.now() }
    return Promise.all(Array.from({ length: n }, () => ban.record(event)))
  }
  return { clock, kv: store, ban, fail, capture }
}

test('the service satisfies AuthThrottle structurally', () => {
  const throttle: AuthThrottle = setup().ban
  assert.equal(typeof throttle.check, 'function')
})

test('defaults are the documented ones', () => {
  assert.deepEqual(banConfigDefaults.main, {
    enabled: true,
    ip_window: 10 * MIN,
    ip_threshold: 10,
    ban_duration: 15 * MIN,
    max_ban: 24 * HOUR,
    repeat_window: 24 * HOUR,
    account_window: HOUR,
    account_threshold: 30,
    account_lock: 15 * MIN,
    account_delay_threshold: 100,
    account_max_delay: 5000,
    auto_ban_rate: 30,
    allowlist: ['127.0.0.0/8', '::1'],
    key_prefix: 'ban:',
  })
  const parsed = banConfigSchema['~standard'].validate({ main: { ip_threshold: '5', allowlist: '10.0.0.0/8 ::1' } })
  assert.ok(!('issues' in parsed && parsed.issues))
  assert.equal((parsed as { value: typeof banConfigDefaults }).value.main.ip_threshold, 5)
})

describe('per-IP bans', () => {
  test('the threshold-th failure bans for ban_duration', async () => {
    const { ban, fail, clock, capture } = setup()
    await fail('192.0.2.1', '', 9)
    assert.deepEqual(await ban.isBanned('192.0.2.1'), { banned: false })
    await fail('192.0.2.1')
    const verdict = await ban.isBanned('192.0.2.1')
    assert.equal(verdict.banned, true)
    assert.equal(verdict.until, clock.now() + 15 * MIN)
    assert.match(verdict.reason ?? '', /10 auth failures in 10m, last smtp: bad password/)
    assert.equal((await ban.isBanned('192.0.2.2')).banned, false)
    clock.advance(15 * MIN)
    assert.equal((await ban.isBanned('192.0.2.1')).banned, false)
    assert.ok(capture.lines.some((l) => /\[NOTICE\] \[worker:0\] \[ban\] ban: banned 192\.0\.2\.1 for 15m/.test(l)))
    assertLogIds(capture)
  })

  test('failures older than ip_window are forgotten', async () => {
    const { ban, fail, clock } = setup()
    await fail('192.0.2.1', '', 9)
    clock.advance(10 * MIN)
    await fail('192.0.2.1')
    assert.equal((await ban.isBanned('192.0.2.1')).banned, false)
  })

  test('concurrent failures past the threshold ban once', async () => {
    const { ban, fail, capture } = setup()
    await fail('192.0.2.1', '', 25)
    assert.equal(capture.lines.filter((l) => l.includes('ban: banned')).length, 1)
    assert.equal((await ban.list()).length, 1)
  })

  test('IPv6 counts and bans by /64', async () => {
    const { ban, fail } = setup()
    for (let i = 1; i <= 10; i++) await fail(`2001:db8:0:1::${i.toString(16)}`)
    const verdict = await ban.isBanned('2001:db8:0:1:ffff::1')
    assert.equal(verdict.banned, true)
    assert.equal((await ban.isBanned('2001:db8:0:2::1')).banned, false)
    assert.deepEqual(
      (await ban.list()).map((e) => e.target),
      ['2001:db8:0:1::/64'],
    )
  })

  test('IPv4-mapped IPv6 counts as the IPv4 address', async () => {
    const { ban, fail } = setup()
    await fail('::ffff:192.0.2.1', '', 5)
    await fail('192.0.2.1', '', 5)
    assert.equal((await ban.isBanned('::ffff:192.0.2.1')).banned, true)
    assert.equal((await ban.isBanned('192.0.2.1')).banned, true)
  })

  test('a repeat offence doubles the ban, up to max_ban, within repeat_window', async () => {
    const { ban, fail, clock } = setup({ max_ban: HOUR })
    const durations: number[] = []
    for (let offence = 0; offence < 4; offence++) {
      await fail('192.0.2.1', '', 10)
      const { until } = await ban.isBanned('192.0.2.1')
      durations.push((until as number) - clock.now())
      clock.advance((until as number) - clock.now())
    }
    assert.deepEqual(durations, [15 * MIN, 30 * MIN, HOUR, HOUR])
    clock.advance(24 * HOUR)
    await fail('192.0.2.1', '', 10)
    assert.equal(((await ban.isBanned('192.0.2.1')).until as number) - clock.now(), 15 * MIN)
  })

  test('the allowlist is never counted or banned; the default holds loopback', async () => {
    const { ban, fail } = setup()
    for (const ip of ['127.0.0.1', '127.9.9.9', '::1', '::ffff:127.0.0.1']) {
      await fail(ip, '', 20)
      assert.equal((await ban.isBanned(ip)).banned, false, ip)
    }
    await assert.rejects(ban.ban('127.0.0.1', MIN, 'manual'), { code: 'BAN_TARGET' })
    assert.deepEqual(await ban.list(), [])
  })

  test('a configured allowlist replaces the default', async () => {
    const { ban, fail } = setup({ allowlist: ['198.51.100.0/24'] })
    await fail('198.51.100.7', '', 10)
    await fail('127.0.0.1', '', 10)
    assert.equal((await ban.isBanned('198.51.100.7')).banned, false)
    assert.equal((await ban.isBanned('127.0.0.1')).banned, true)
    assert.throws(() => setup({ allowlist: ['nope'] }), { code: 'BAN_CONFIG' })
  })
})

describe('per-account locks', () => {
  test('the threshold-th failure from one source locks the account for that source only, case-insensitively', async () => {
    const { ban, fail, clock, capture } = setup({ account_threshold: 3 })
    await fail('192.0.2.1', 'Alice')
    await fail('192.0.2.2', 'ALICE')
    assert.deepEqual(await ban.check('192.0.2.200', 'alice'), { blocked: false })
    await fail('192.0.2.3', 'alice')
    assert.deepEqual(await ban.check('192.0.2.200', 'Alice'), { blocked: false, locked: true })
    assert.deepEqual(await ban.check('192.0.3.1', 'alice'), { blocked: false })
    assert.deepEqual(await ban.check('192.0.2.200', 'bob'), { blocked: false })
    assert.equal((await ban.isBanned('192.0.2.200')).banned, false)
    clock.advance(15 * MIN)
    assert.deepEqual(await ban.check('192.0.2.200', 'alice'), { blocked: false })
    assert.ok(capture.lines.some((l) => l.includes('ban: locked account alice from 192.0.2.0/24 for 15m')))
  })

  test('a source is an IPv4 /24 or an IPv6 /56', async () => {
    const { ban, fail } = setup({ account_threshold: 3 })
    await fail('2001:db8:0:1::1', 'alice')
    await fail('2001:db8:0:2::1', 'alice')
    await fail('2001:db8:0:ff::1', 'alice')
    assert.equal((await ban.check('2001:db8:0:80::9', 'alice')).locked, true)
    assert.equal((await ban.check('2001:db8:0:100::1', 'alice')).locked, undefined)
  })

  test('one IP failing 1,000 times for alice: that source is locked, alice still signs in from another', async () => {
    const { ban, fail, clock } = setup()
    await fail('203.0.113.66', 'alice', 1000)
    assert.equal((await ban.check('203.0.113.66', 'alice')).blocked, true)
    assert.deepEqual(await ban.check('203.0.113.7', 'alice'), { blocked: false, locked: true, delayMs: 5000 })
    const fresh = await ban.check('198.51.100.1', 'alice')
    assert.equal(fresh.locked, undefined)
    assert.equal(fresh.delayMs, 5000)
    await ban.success({ ip: '198.51.100.1', username: 'alice', protocol: 'imap', at: clock.now() })
    assert.deepEqual(await ban.check('198.51.100.1', 'alice'), { blocked: false })
    assert.equal((await ban.check('203.0.113.66', 'alice')).blocked, true)
  })

  test('past account_delay_threshold every attempt waits, doubling from 100ms up to account_max_delay', async () => {
    const { ban, fail } = setup({ account_delay_threshold: 5, account_max_delay: 1000 })
    const delays: (number | undefined)[] = []
    for (let i = 0; i < 10; i++) {
      await fail(`192.0.${i}.1`, 'alice')
      delays.push((await ban.check('198.51.100.1', 'alice')).delayMs)
    }
    assert.deepEqual(delays, [undefined, undefined, undefined, undefined, undefined, 100, 200, 400, 800, 1000])
    await fail('192.0.99.1', 'alice', 1000)
    assert.equal((await ban.check('198.51.100.1', 'alice')).delayMs, 1000)
  })

  test('unlock lifts the locks of every source and forgets the failures', async () => {
    const { ban, fail, capture } = setup({ account_threshold: 3, account_delay_threshold: 3 })
    await fail('192.0.2.1', 'alice', 3)
    await fail('198.51.100.1', 'alice', 3)
    assert.equal((await ban.check('192.0.2.1', 'alice')).locked, true)
    assert.equal(await ban.unlock('ALICE'), true)
    assert.deepEqual(await ban.check('192.0.2.1', 'alice'), { blocked: false })
    assert.deepEqual(await ban.check('198.51.100.1', 'alice'), { blocked: false })
    assert.equal(await ban.unlock('alice'), false)
    await fail('192.0.2.1', 'alice', 2)
    assert.equal((await ban.check('192.0.2.1', 'alice')).locked, undefined)
    assert.ok(capture.lines.some((l) => l.includes('ban: unlocked account "alice"')))
  })

  test('success clears the account counters, not the IP counter', async () => {
    const { ban, fail, clock } = setup({ account_threshold: 3 })
    await fail('192.0.2.1', 'alice', 2)
    await ban.success({ ip: '192.0.2.1', username: 'Alice', protocol: 'imap', at: clock.now() })
    await fail('192.0.2.1', 'alice', 2)
    assert.equal((await ban.check('192.0.2.2', 'alice')).blocked, false)
    await fail('192.0.2.1', '', 6)
    assert.equal((await ban.isBanned('192.0.2.1')).banned, true)
  })

  test('check blocks on an IP ban; an account lock alone only marks the attempt as locked', async () => {
    const { ban, fail } = setup({ account_threshold: 10, account_lock: HOUR })
    await fail('192.0.2.1', 'alice', 10)
    assert.deepEqual(await ban.check('192.0.2.1', 'alice'), { blocked: true, retryAfterMs: 15 * MIN })
    assert.deepEqual(await ban.check('192.0.2.2', 'alice'), { blocked: false, locked: true })
    assert.deepEqual(await ban.check('192.0.2.1', 'bob'), { blocked: true, retryAfterMs: 15 * MIN })
    assert.deepEqual(await ban.check('192.0.2.1', ''), { blocked: true, retryAfterMs: 15 * MIN })
  })

  test('an empty or unparsable ip: never banned; the account is locked for unknown sources', async () => {
    const { ban, fail, capture } = setup({ account_threshold: 3 })
    for (const ip of ['', 'unknown']) {
      assert.deepEqual(await ban.isBanned(ip), { banned: false })
      await fail(ip, 'carol', 15)
      assert.deepEqual(await ban.isBanned(ip), { banned: false })
    }
    assert.equal((await ban.check('', 'carol')).locked, true)
    assert.equal((await ban.check('192.0.2.1', 'carol')).locked, undefined)
    assert.deepEqual(await ban.list(), [])
    assert.ok(capture.lines.some((l) => l.includes('ban: locked account carol from unknown')))
  })

  test('an account holds a bounded number of source locks; past it a new one is refused with an error', async () => {
    const { ban, fail, capture } = setup({ account_threshold: 1, auto_ban_rate: 1000 })
    for (let i = 0; i < 257; i++) await fail(`10.${i >> 8}.${i & 255}.1`, 'alice')
    assert.equal((await ban.check('10.0.255.9', 'alice')).locked, true)
    assert.equal((await ban.check('10.1.0.9', 'alice')).locked, undefined)
    assert.ok(capture.lines.some((l) => /^\[ERROR\].*ban: account alice not locked from 10\.1\.0\.0\/24: 256/.test(l)))
  })
})

describe('kept state', () => {
  test('a flood of 200k counter keys never removes a ban or a lock', async () => {
    const { ban, fail, kv } = setup({ account_threshold: 3 })
    await fail('192.0.2.1', 'alice', 10)
    for (let i = 0; i < 200_000; i++) await kv.incr(`ban:fail:user:flood${i}`, 1, 3600)
    assert.equal((await ban.isBanned('192.0.2.1')).banned, true)
    assert.equal((await ban.check('192.0.2.1', 'alice')).blocked, true)
    assert.equal((await ban.check('192.0.2.9', 'alice')).locked, true)
    assert.deepEqual(
      (await ban.list()).map((e) => e.target),
      ['192.0.2.1'],
    )
  })

  test('past auto_ban_rate a new IP ban is refused with an error; locks are still made; bans in force stay', async () => {
    const { ban, fail, clock, capture } = setup({ auto_ban_rate: 2, ip_threshold: 2, account_threshold: 2 })
    await fail('192.0.2.1', '', 2)
    await fail('192.0.2.2', '', 2)
    await fail('192.0.2.3', 'alice', 2)
    assert.equal((await ban.isBanned('192.0.2.2')).banned, true)
    assert.equal((await ban.isBanned('192.0.2.3')).banned, false)
    assert.equal((await ban.check('192.0.2.3', 'alice')).locked, true)
    assert.ok(capture.lines.some((l) => /^\[ERROR\].*ban: ban of 192\.0\.2\.3 refused: 2 automatic bans/.test(l)))
    clock.advance(MIN)
    await fail('192.0.2.3', '', 2)
    assert.equal((await ban.isBanned('192.0.2.3')).banned, true)
    assert.equal((await ban.isBanned('192.0.2.1')).banned, true)
    assertLogIds(capture)
  })

  test('throwaway addresses that use up auto_ban_rate leave account locks and failure counting on', async () => {
    const { ban, fail, capture } = setup()
    for (let d = 0; d < 30; d++) await fail(`10.9.${d}.1`, '', 10)
    const attacker = '198.51.100.99'
    let guesses = 0
    while (guesses < 1000 && !(await ban.check(attacker, 'alice')).blocked) {
      await fail(attacker, 'alice')
      guesses++
    }
    assert.equal(guesses, 10)
    assert.equal((await ban.isBanned(attacker)).banned, false)
    assert.ok(capture.lines.some((l) => /^\[ERROR\].*ban: ban of 198\.51\.100\.99 refused/.test(l)))
    const decoys = await Promise.all([...Array(30).keys()].map((d) => ban.isBanned(`10.9.${d}.1`)))
    assert.equal(decoys.filter((v) => v.banned).length, 30)
    for (const ip of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) await fail(ip, 'carol', 10)
    assert.equal((await ban.check('203.0.113.50', 'carol')).locked, true)
    assert.equal((await ban.list()).length, 30)
  })

  test('past auto_ban_rate an address gets ip_threshold attempts a minute, shared by all its connections', async () => {
    const attempts = async (connections: number) => {
      const { ban, fail, clock } = setup()
      for (let d = 0; d < 30; d++) await fail(`10.9.${d}.1`, '', 10)
      const attacker = '198.51.100.99'
      await fail(attacker, '', 10)
      let checked = 0
      let n = 0
      await Promise.all(
        Array.from({ length: connections }, async () => {
          for (;;) {
            const name = `user${n++}`
            const verdict = await ban.check(attacker, name)
            if (verdict.blocked) return
            assert.equal(verdict.delayMs, undefined)
            checked++
            await fail(attacker, name)
          }
        }),
      )
      assert.equal((await ban.isBanned(attacker)).banned, false)
      assert.equal((await ban.check('198.51.100.98', 'someone')).blocked, false)
      clock.advance(MIN)
      assert.equal((await ban.check(attacker, 'next-minute')).blocked, false)
      await fail(attacker, 'next-minute', 10)
      assert.equal((await ban.isBanned(attacker)).banned, true)
      return checked
    }
    assert.equal(await attempts(1), 10)
    assert.equal(await attempts(20), 10)
    // with the rate unspent an address is not counted down: it is banned at ip_threshold failures instead
    const { ban, clock } = setup()
    for (let i = 0; i < 15; i++) assert.equal((await ban.check('198.51.100.7', `user${i}`)).blocked, false)
    // a success gives its attempt back; an address that is none has no count
    for (const ip of ['198.51.100.7', 'unknown'])
      await ban.success({ ip, username: '', protocol: 'imap', at: clock.now() })
  })

  test('a name with no account is never locked and keeps no state', async () => {
    const kept: string[] = []
    const lockKeys: string[] = []
    const clock = fakeClock()
    // a small store, so the spray below is ten times what it holds, as a million names are for the default store
    const memory = createMemoryKv(clock, 60_000, 1_000)
    const recording: KeyValueStore = {
      ...memory,
      set: (key, value, write, signal) => {
        if (typeof write === 'object' && write.keep) kept.push(key)
        if (key.includes('lock')) lockKeys.push(key)
        return memory.set(key, value, write, signal)
      },
      incr: (key, by, write, signal) => {
        if (typeof write === 'object' && write.keep) kept.push(key)
        return memory.incr(key, by, write, signal)
      },
    }
    const exists = async (name: string) => name.toLowerCase() === 'alice'
    const { ban, fail } = setup({ allowlist: ['203.0.113.0/24'] }, recording, exists)
    await fail('203.0.113.1', 'alice', 30)
    await fail('203.0.113.2', 'ghost', 30)
    assert.equal((await ban.check('203.0.113.9', 'alice')).locked, true)
    assert.equal((await ban.check('203.0.113.9', 'ghost')).locked, undefined)
    assert.deepEqual(lockKeys, ['ban:locks:alice'])
    kept.length = 0
    lockKeys.length = 0
    const spray = setup({ allowlist: ['192.0.2.0/24'], account_threshold: 1 }, recording, exists)
    for (let i = 0; i < 10_000; i += 1000)
      await Promise.all(Array.from({ length: 1000 }, (_, j) => spray.fail('192.0.2.7', `nobody${i + j}`)))
    assert.deepEqual(await spray.ban.check('192.0.2.7', 'nobody9999'), { blocked: false })
    assert.deepEqual([kept, lockKeys], [[], []])
  })

  test('a store refusing kept keys (KV_FULL) logs an error', async () => {
    const clock = fakeClock()
    const { ban, fail, capture } = setup({ ip_threshold: 1 }, createMemoryKv(clock, 60_000, 100, 2))
    await fail('192.0.2.1')
    await fail('192.0.2.2')
    assert.equal((await ban.isBanned('192.0.2.2')).banned, false)
    assert.ok(
      capture.lines.some((l) => /^\[ERROR\].*ban: recording an auth failure from 192\.0\.2\.2.*kept keys/.test(l)),
    )
  })
})

describe('manual bans', () => {
  test('ban an address, its /64, a range; list and unban them', async () => {
    const { ban, clock } = setup()
    const one = await ban.ban('192.0.2.9', HOUR, 'spam')
    assert.deepEqual(one, { target: '192.0.2.9', until: clock.now() + HOUR, reason: 'spam' })
    assert.equal((await ban.ban('2001:db8:5::7', HOUR, 'six')).target, '2001:db8:5::/64')
    assert.equal((await ban.ban('198.51.100.77/24', 2 * HOUR, 'net')).target, '198.51.100.0/24')
    assert.equal((await ban.ban('2001:db8:aa::/48', HOUR, 'net6')).target, '2001:db8:aa::/48')

    assert.equal((await ban.isBanned('2001:db8:5::1')).reason, 'six')
    assert.deepEqual(await ban.isBanned('198.51.100.1'), { banned: true, until: clock.now() + 2 * HOUR, reason: 'net' })
    assert.equal((await ban.isBanned('2001:db8:aa:bb::1')).reason, 'net6')
    assert.equal((await ban.isBanned('198.51.101.1')).banned, false)
    assert.deepEqual((await ban.list()).map((e) => e.target).sort(), [
      '192.0.2.9',
      '198.51.100.0/24',
      '2001:db8:5::/64',
      '2001:db8:aa::/48',
    ])

    assert.equal(await ban.unban('198.51.100.0/24'), true)
    assert.equal(await ban.unban('198.51.100.0/24'), false)
    assert.equal(await ban.unban('2001:db8:5::99'), true)
    assert.equal(await ban.unban('192.0.2.9'), true)
    assert.equal(await ban.unban('192.0.2.9'), false)
    assert.equal(await ban.unban('not an ip'), false)
    assert.equal((await ban.isBanned('198.51.100.1')).banned, false)
    assert.deepEqual(
      (await ban.list()).map((e) => e.target),
      ['2001:db8:aa::/48'],
    )
    assert.equal(await ban.unban('2001:db8:aa::/48'), true)
    assert.deepEqual(await ban.list(), [])
  })

  test('the longer of an address ban and a range ban wins; a re-ban replaces', async () => {
    const { ban, clock } = setup()
    await ban.ban('192.0.2.0/24', HOUR, 'range')
    await ban.ban('192.0.2.1', 2 * HOUR, 'host')
    assert.equal((await ban.isBanned('192.0.2.1')).reason, 'host')
    await ban.ban('192.0.2.0/24', 3 * HOUR, 'longer range')
    assert.equal((await ban.isBanned('192.0.2.1')).reason, 'longer range')
    assert.equal((await ban.list()).length, 2)
    clock.advance(3 * HOUR)
    assert.deepEqual(await ban.list(), [])
  })

  test('unban forgets offences, so the next ban is a first one', async () => {
    const { ban, fail, clock } = setup()
    await fail('192.0.2.1', '', 10)
    assert.equal(await ban.unban('192.0.2.1'), true)
    await fail('192.0.2.1', '', 10)
    assert.equal(((await ban.isBanned('192.0.2.1')).until as number) - clock.now(), 15 * MIN)
  })

  test('a ban costs the same however many are listed; the list keeps the newest 10 000', async () => {
    const banMany = async (n: number, kv?: KeyValueStore) => {
      const { ban } = setup({}, kv)
      for (let i = 0; i < n; i++) await ban.ban(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, HOUR, 'flood')
      return ban
    }
    /** The bytes of keys and values one more ban moves through the store after `n`: a growing list would grow it. */
    const lastBanTraffic = async (n: number) => {
      const kv = createMemoryKv(fakeClock())
      let bytes = 0
      const counted: KeyValueStore = {
        async get(key, signal) {
          const value = await kv.get(key, signal)
          bytes += key.length + (value?.length ?? 0)
          return value
        },
        async set(key, value, write, signal) {
          bytes += key.length + value.length
          return kv.set(key, value, write, signal)
        },
        async incr(key, by, write, signal) {
          bytes += key.length
          return kv.incr(key, by, write, signal)
        },
        async delete(key, signal) {
          bytes += key.length
          return kv.delete(key, signal)
        },
      }
      const ban = await banMany(n, counted)
      const before = bytes
      await ban.ban('10.255.255.255', HOUR, 'flood')
      return bytes - before
    }
    // index slots with as many digits: equal keys, equal bytes
    assert.equal(await lastBanTraffic(8000), await lastBanTraffic(1000))
    const ban = await banMany(10_002)
    const listed = (await ban.list()).map((e) => e.target)
    assert.equal(listed.length, 10_000)
    assert.deepEqual([listed[0], listed.at(-1)], ['10.0.0.2', '10.0.39.17'])
    assert.equal(await ban.unban('10.0.39.17'), true)
    assert.equal((await ban.list()).length, 9999)
  })

  test('list drops expired entries', async () => {
    const { ban, clock } = setup()
    await ban.ban('192.0.2.1', MIN, 'short')
    await ban.ban('192.0.2.2', HOUR, 'long')
    clock.advance(MIN)
    assert.deepEqual(
      (await ban.list()).map((e) => e.target),
      ['192.0.2.2'],
    )
  })

  test('a bad target throws BAN_TARGET', async () => {
    const { ban } = setup()
    await assert.rejects(ban.ban('example.com', MIN, 'x'), { code: 'BAN_TARGET' })
  })
})

test('enabled = false: nothing is counted, banned or blocked', async () => {
  const { ban, fail, kv, clock } = setup({ enabled: false, account_threshold: 1 })
  await ban.ban('192.0.2.1', HOUR, 'manual')
  await fail('192.0.2.2', 'alice', 20)
  await ban.success({ ip: '192.0.2.2', username: 'alice', protocol: 'smtp', at: clock.now() })
  assert.deepEqual(await ban.isBanned('192.0.2.1'), { banned: false })
  assert.deepEqual(await ban.check('192.0.2.2', 'alice'), { blocked: false })
  assert.equal(await kv.get('ban:fail:ip:192.0.2.2'), null)
})

test('key_prefix namespaces every key', async () => {
  const clock = fakeClock()
  const kv = createMemoryKv(clock)
  const { log } = capturedLog()
  const a = createBanService({ kv, log, clock, config: { main: { key_prefix: 'a:' } } })
  const b = createBanService({ kv, log, clock, config: { main: { key_prefix: 'b:' } } })
  await a.ban('192.0.2.1', HOUR, 'x')
  assert.equal((await a.isBanned('192.0.2.1')).banned, true)
  assert.equal((await b.isBanned('192.0.2.1')).banned, false)
  assert.notEqual(await kv.get('a:ip:192.0.2.1'), null)
})

describe('an unreachable store', () => {
  const down: KeyValueStore = {
    get: async () => {
      throw new HarakaError('KV_UNAVAILABLE', 'kv down', { temporary: true })
    },
    set: async () => {
      throw new HarakaError('KV_UNAVAILABLE', 'kv down', { temporary: true })
    },
    incr: async () => {
      throw new HarakaError('KV_UNAVAILABLE', 'kv down', { temporary: true })
    },
    delete: async () => {
      throw new HarakaError('KV_UNAVAILABLE', 'kv down', { temporary: true })
    },
  }

  test('reads fail open, writes never reject; both log a warning with the scope', async () => {
    const { ban, fail, capture, clock } = setup({}, down)
    assert.deepEqual(await ban.isBanned('192.0.2.1'), { banned: false })
    assert.deepEqual(await ban.check('192.0.2.1', 'alice'), { blocked: false })
    await fail('192.0.2.1', 'alice')
    await ban.success({ ip: '192.0.2.1', username: 'alice', protocol: 'smtp', at: clock.now() })
    const warnings = capture.lines.filter((l) => l.startsWith('[WARN] [worker:0]'))
    assert.ok(warnings.some((l) => l.includes('ban: ban lookup for 192.0.2.1 failed, allowing: kv down')))
    assert.ok(warnings.some((l) => l.includes('ban: lock lookup for alice failed, allowing: kv down')))
    assert.ok(warnings.some((l) => l.includes('ban: recording an auth failure from 192.0.2.1 for alice failed')))
    assert.ok(warnings.some((l) => l.includes('ban: clearing failures of alice failed')))
    await assert.rejects(ban.list(), /kv down/)
    assertLogIds(capture)
  })

  test("an abort is the caller's and propagates", async () => {
    const { ban } = setup()
    const signal = AbortSignal.abort(new Error('client gone'))
    await assert.rejects(ban.isBanned('192.0.2.1', signal), /client gone/)
    await assert.rejects(ban.check('192.0.2.1', 'alice', signal), /client gone/)
  })
})

test('formatDuration', () => {
  assert.equal(formatDuration(90_000), '90s')
  assert.equal(formatDuration(2 * 86_400_000), '2d')
  assert.equal(formatDuration(1500), '1500ms')
  assert.equal(formatDuration(0), '0ms')
})

describe('haraka:ban (metrics)', () => {
  test('a ban, a lock, a lift and a refusal publish their scope and origin, never the address', async () => {
    const seen: Record<string, unknown>[] = []
    const collect = (m: unknown) => void seen.push(m as Record<string, unknown>)
    diagnostics_channel.subscribe('haraka:ban', collect)
    const { ban, fail } = setup({ ip_threshold: 5, account_threshold: 2, allowlist: [] })
    try {
      await fail('192.0.2.1', '', 5)
      await fail('198.51.100.1', 'carol', 2)
      await ban.ban('10.0.0.0/8', 60_000, 'operator')
      await ban.ban('203.0.113.5', 60_000, 'operator')
      assert.equal((await ban.isBanned('192.0.2.1')).banned, true)
      // the IP is not banned, the account is locked: a hit on the account only
      assert.equal((await ban.check('198.51.100.9', 'carol')).locked, true)
      assert.equal((await ban.check('203.0.113.5', 'dave')).blocked, true)
      await ban.unban('192.0.2.1')
      await ban.unban('10.0.0.0/8')
      await ban.unlock('carol')
    } finally {
      diagnostics_channel.unsubscribe('haraka:ban', collect)
    }
    assert.deepEqual(seen, [
      { event: 'banned', scope: 'ip', origin: 'auto' },
      { event: 'banned', scope: 'account', origin: 'auto' },
      { event: 'banned', scope: 'range', origin: 'manual' },
      { event: 'banned', scope: 'ip', origin: 'manual' },
      { event: 'hit', scope: 'ip' },
      { event: 'hit', scope: 'account' },
      { event: 'hit', scope: 'ip' },
      { event: 'lifted', scope: 'ip' },
      { event: 'lifted', scope: 'range' },
      { event: 'lifted', scope: 'account' },
    ])
  })
})
