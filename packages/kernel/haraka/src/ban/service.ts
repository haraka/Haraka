import diagnostics_channel from 'node:diagnostics_channel'
import { HarakaError, type Cancellable, type Clock, type KeyValueStore, type Logger, createServiceRef } from '#core'
import {
  type Address,
  banKey,
  type Cidr,
  cidrText,
  contains,
  isSingleKey,
  parseAddress,
  parseCidr,
  sourceKey,
} from './address.ts'
import { systemClock } from './clock.ts'
import { type BanConfig, banConfigDefaults } from './config.ts'

export interface BanVerdict {
  readonly banned: boolean
  readonly until?: number
  readonly reason?: string
}

/** `target` is an IPv4 address, an IPv6 /64, or a range banned with `ban()`. */
export interface BanEntry {
  readonly target: string
  readonly until: number
  readonly reason: string
}

export interface AuthAttempt {
  readonly ip: string
  readonly username: string
  readonly protocol: string
  readonly at: number
}

export interface AuthFailure extends AuthAttempt {
  readonly reason: string
}

/**
 * Satisfies `AuthThrottle` from haraka-suite/auth structurally (auth depends on ban, not the reverse). An empty or
 * unparsable ip is never banned and is not counted; its account still is. Reads fail open: when the KV store is
 * unreachable nothing is banned or locked, and a warning is logged.
 */
export interface BanService {
  /** Listeners call this when a connection arrives. */
  isBanned(ip: string, signal?: Cancellable): Promise<BanVerdict>
  /**
   * Blocked when the IP is banned, or past `auto_ban_rate` has spent its attempts this minute; `retryAfterMs` is until
   * then. `locked`: the account is locked for the IP's source, so the caller refuses even the right password, and
   * answers exactly as for a wrong one. `delayMs`: the caller waits this long before checking the credentials.
   */
  check(
    ip: string,
    username: string,
    signal?: Cancellable,
  ): Promise<{
    readonly blocked: boolean
    readonly retryAfterMs?: number
    readonly locked?: boolean
    readonly delayMs?: number
  }>
  /** Fire-and-forget: the promise never rejects (KV errors are logged), so callers need not await it. */
  record(event: AuthFailure): Promise<void>
  /** Clears the account's failure counters (all sources, and this source's); the IP's stays. Never rejects. */
  success(event: AuthAttempt): Promise<void>
  /** A single address bans its ban unit (IPv6: its /64). Throws `BAN_TARGET` for a bad or allowlisted target. */
  ban(ipOrCidr: string, durationMs: number, reason: string): Promise<BanEntry>
  /** Lifts a ban and forgets the address's failures and offences. False when nothing was banned. */
  unban(ipOrCidr: string): Promise<boolean>
  /** Lifts the account's locks of every source and forgets its failures. False when the account was not locked. */
  unlock(username: string): Promise<boolean>
  /** Active bans, from a best-effort index. */
  list(): Promise<BanEntry[]>
}

export const banServiceRef = createServiceRef<BanService>('ban.service')

/** `node:diagnostics_channel` names and messages of the ban service (core `DiagnosticChannels` style). */
export interface BanChannels {
  /**
   * `banned` (an address, its IPv6 /64, a range, or an account lock; `origin` says whether the failure count or an
   * operator did it), `lifted` (unban, unlock), or `hit`: a connection or a login refused by an active ban.
   */
  'haraka:ban':
    | { readonly event: 'banned'; readonly scope: 'ip' | 'range' | 'account'; readonly origin: 'auto' | 'manual' }
    | { readonly event: 'lifted' | 'hit'; readonly scope: 'ip' | 'range' | 'account' }
}

const banChannel = diagnostics_channel.channel('haraka:ban')

const publish = (message: BanChannels['haraka:ban']) => {
  if (banChannel.hasSubscribers) banChannel.publish(message)
}

export interface BanServiceOptions {
  readonly kv: KeyValueStore
  readonly log: Logger
  readonly clock?: Clock
  /** Missing settings take `banConfigDefaults`. */
  readonly config?: { readonly main?: Partial<BanConfig['main']> }
  /**
   * Whether a login names an account (the directory). A name without one is never locked: a lock only refuses the
   * right password, so made-up names keep no state. Default: every name is an account.
   */
  readonly accountExists?: (username: string) => Promise<boolean>
}

/**
 * `list()` finds single-key bans through a ring of this many slots, each naming one banned key: a ban writes one slot
 * instead of rewriting a growing list. Past it the oldest are not listed; the bans themselves are unaffected.
 */
const INDEX_LIMIT = 10_000

/** Sources one account can be locked for at once; past it a new source is refused, so the lock key stays small. */
const LOCKED_SOURCES = 256

/** The first wait past `account_delay_threshold`; each further failure doubles it. */
const FIRST_DELAY_MS = 100

const NOT_BANNED: BanVerdict = { banned: false }

export function formatDuration(ms: number): string {
  for (const [unit, size] of [
    ['d', 86_400_000],
    ['h', 3_600_000],
    ['m', 60_000],
    ['s', 1000],
  ] as const) {
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`
  }
  return `${ms}ms`
}

const readEntry = (raw: string | null): BanEntry | undefined =>
  raw === null ? undefined : (JSON.parse(raw) as BanEntry)
const readList = (raw: string | null): BanEntry[] => (raw === null ? [] : (JSON.parse(raw) as BanEntry[]))

function parseAllowlist(list: readonly string[]): Cidr[] {
  return list.map((text) => {
    const cidr = parseCidr(text)
    if (cidr === null) throw new HarakaError('BAN_CONFIG', `ban: allowlist entry ${JSON.stringify(text)} is not a CIDR`)
    return cidr
  })
}

/**
 * Counts auth failures per IP (IPv6 per /64), per account, and per account and source in a KeyValueStore. An account
 * is locked only for the source that failed (`sourceKey`); across all sources it only slows down, so no client can
 * lock its owner out. Every process sharing the store (Redis) sees one count. Reaching a threshold is detected by the
 * INCR that returns exactly the threshold, so one process bans, once, even when several record failures at once.
 */
export function createBanService(options: BanServiceOptions): BanService {
  const { kv, log } = options
  const clock = options.clock ?? systemClock
  const cfg = { ...banConfigDefaults.main, ...options.config?.main }
  const allowlist = parseAllowlist(cfg.allowlist)
  const accountExists = options.accountExists ?? (async () => true)
  const p = cfg.key_prefix
  const keys = {
    ipFailures: (key: string) => `${p}fail:ip:${key}`,
    userFailures: (user: string) => `${p}fail:user:${user}`,
    sourceFailures: (user: string, source: string) => `${p}fail:source:${source} ${user}`,
    ban: (key: string) => `${p}ip:${key}`,
    offences: (key: string) => `${p}offences:${key}`,
    locks: (user: string) => `${p}locks:${user}`,
    attempts: (key: string, minute: number) => `${p}attempts:${key}:${minute}`,
    banRefused: (key: string) => `${p}refused:${key}`,
    ranges: `${p}ranges`,
    autoBudget: (minute: number) => `${p}auto:${minute}`,
    indexCount: `${p}index:n`,
    indexSlot: (n: number) => `${p}index:${n % INDEX_LIMIT}`,
  }
  const allowed = (address: Address) => allowlist.some((cidr) => contains(cidr, address))
  const ttl = (ms: number) => ms / 1000
  const kept = (ms: number) => ({ ttl: ttl(ms), keep: true })

  /** Rewrites a JSON list key, dropping expired entries; the key lives as long as its longest entry. */
  async function updateList(key: string, change: (entries: BanEntry[]) => BanEntry[]): Promise<void> {
    const now = clock.now()
    const entries = change(readList(await kv.get(key)).filter((e) => e.until > now))
    if (entries.length === 0) {
      await kv.delete(key)
      return
    }
    const last = entries.reduce((until, e) => Math.max(until, e.until), 0)
    await kv.set(key, JSON.stringify(entries), kept(last - now))
  }

  async function banKeyUntil(key: string, until: number, reason: string): Promise<BanEntry> {
    const entry = { target: key, until, reason }
    await kv.set(keys.ban(key), JSON.stringify(entry), kept(until - clock.now()))
    const slot = await kv.incr(keys.indexCount, 1, { keep: true })
    await kv.set(keys.indexSlot(slot), key, kept(until - clock.now()))
    return entry
  }

  /**
   * Automatic IP bans are kept keys an address flood makes: at most `auto_ban_rate` a minute, so their number stays
   * bounded by design. Account locks take no part: a budget spent by throwaway addresses must not lift them. A refused
   * ban keeps counting the address, which is tried again at each further `ip_threshold`; `attemptsSpent` limits it
   * meanwhile.
   */
  async function withinBudget(key: string): Promise<boolean> {
    const n = await kv.incr(keys.autoBudget(Math.floor(clock.now() / 60_000)), 1, { ttl: 120, keep: true })
    if (n <= cfg.auto_ban_rate) return true
    await kv.set(keys.banRefused(key), '1', ttl(cfg.ip_window))
    log.error(`ban: ban of ${key} refused: ${cfg.auto_ban_rate} automatic bans this minute (auto_ban_rate)`)
    return false
  }

  async function autoBan(key: string, count: number, event: AuthFailure): Promise<void> {
    if (!(await withinBudget(key))) return
    await kv.delete(keys.banRefused(key))
    const offence = Number((await kv.get(keys.offences(key))) ?? 0) + 1
    await kv.set(keys.offences(key), String(offence), kept(cfg.repeat_window))
    const duration = Math.min(cfg.max_ban, cfg.ban_duration * 2 ** (offence - 1))
    const reason = `${count} auth failures in ${formatDuration(cfg.ip_window)}, last ${event.protocol}: ${event.reason}`
    const entry = await banKeyUntil(key, clock.now() + duration, reason)
    await kv.delete(keys.ipFailures(key))
    log.notice(`ban: banned ${key} for ${formatDuration(duration)} (offence ${offence}): ${reason}`, {
      ip: key,
      until: new Date(entry.until).toISOString(),
    })
    publish({ event: 'banned', scope: 'ip', origin: 'auto' })
  }

  async function lockSource(user: string, source: string, count: number, event: AuthFailure): Promise<void> {
    const counter = keys.sourceFailures(user, source)
    const until = clock.now() + cfg.account_lock
    const reason = `${count} auth failures in ${formatDuration(cfg.account_window)}, last from ${event.ip || 'unknown'}`
    // a lock only refuses the right password, which a name without an account has not: it would be state to no end
    if (!(await accountExists(event.username))) {
      await kv.delete(counter)
      return
    }
    let full = false
    await updateList(keys.locks(user), (entries) => {
      const others = entries.filter((e) => e.target !== source)
      full = others.length >= LOCKED_SOURCES
      return full ? entries : [...others, { target: source, until, reason }]
    })
    await kv.delete(counter)
    if (full) {
      log.error(`ban: account ${user} not locked from ${source}: ${LOCKED_SOURCES} sources locked already`)
      return
    }
    log.notice(`ban: locked account ${user} from ${source} for ${formatDuration(cfg.account_lock)}: ${reason}`, {
      account: user,
      until: new Date(until).toISOString(),
    })
    publish({ event: 'banned', scope: 'account', origin: 'auto' })
  }

  /** Reads fail open; an abort is the caller's, so it propagates. */
  async function failOpen<T>(what: string, signal: Cancellable, read: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await read()
    } catch (err) {
      if (signal?.aborted) throw err
      log.warn(`ban: ${what} failed, allowing: ${(err as Error).message}`)
      return fallback
    }
  }

  async function settle(what: string, work: Promise<unknown>[]): Promise<void> {
    for (const result of await Promise.allSettled(work)) {
      if (result.status === 'rejected') {
        const err = result.reason as HarakaError
        const line = `ban: ${what} failed: ${err.message}`
        if (err.code === 'KV_FULL') log.error(line)
        else log.warn(line)
      }
    }
  }

  async function isBanned(ip: string, signal?: Cancellable): Promise<BanVerdict> {
    const address = parseAddress(ip)
    if (!cfg.enabled || address === null || allowed(address)) return NOT_BANNED
    const [single, ranges] = await failOpen(
      `ban lookup for ${ip}`,
      signal,
      () => Promise.all([kv.get(keys.ban(banKey(address)), signal), kv.get(keys.ranges, signal)]),
      [null, null],
    )
    const now = clock.now()
    const hits = [readEntry(single), ...readList(ranges).filter((e) => contains(parseCidr(e.target) as Cidr, address))]
    const active = hits.filter((e): e is BanEntry => e !== undefined && e.until > now)
    if (active.length === 0) return NOT_BANNED
    publish({ event: 'hit', scope: 'ip' })
    const longest = active.reduce((a, b) => (b.until > a.until ? b : a))
    return { banned: true, until: longest.until, reason: longest.reason }
  }

  const sourceOf = (ip: string) => {
    const address = parseAddress(ip)
    return address === null ? 'unknown' : sourceKey(address)
  }

  async function lockedUntil(user: string, source: string, signal: Cancellable): Promise<number | undefined> {
    if (!cfg.enabled || user === '') return undefined
    const raw = await failOpen(`lock lookup for ${user}`, signal, () => kv.get(keys.locks(user), signal), null)
    const until = readList(raw).find((e) => e.target === source)?.until
    return until !== undefined && until > clock.now() ? until : undefined
  }

  async function delayFor(user: string, signal: Cancellable): Promise<number> {
    if (!cfg.enabled || user === '') return 0
    const raw = await failOpen(`failure count of ${user}`, signal, () => kv.get(keys.userFailures(user), signal), null)
    const over = Number(raw ?? 0) - cfg.account_delay_threshold
    return over > 0 ? Math.min(cfg.account_max_delay, FIRST_DELAY_MS * 2 ** (over - 1)) : 0
  }

  /**
   * While `auto_ban_rate` is spent, an address gets `ip_threshold` attempts a minute in place of a ban. Every attempt is
   * counted when it starts, and a success gives its attempt back, so parallel connections share one count, and those
   * already in flight count too. Returns until when the address is refused; 0 to go ahead.
   */
  async function attemptsSpent(ip: string, signal: Cancellable): Promise<number> {
    const address = parseAddress(ip)
    if (!cfg.enabled || address === null || allowed(address)) return 0
    const minute = Math.floor(clock.now() / 60_000)
    const spent = await failOpen(
      `attempt count of ${ip}`,
      signal,
      async () => {
        const [n, bans] = await Promise.all([
          kv.incr(keys.attempts(banKey(address), minute), 1, { ttl: 120 }, signal),
          kv.get(keys.autoBudget(minute), signal),
        ])
        return n > cfg.ip_threshold && Number(bans ?? 0) >= cfg.auto_ban_rate
      },
      false,
    )
    return spent ? (minute + 1) * 60_000 : 0
  }

  return {
    isBanned,

    async check(ip, username, signal) {
      const user = username.toLowerCase()
      const [verdict, spentUntil, locked, delayMs] = await Promise.all([
        isBanned(ip, signal),
        attemptsSpent(ip, signal),
        lockedUntil(user, sourceOf(ip), signal),
        delayFor(user, signal),
      ])
      const until = Math.max(verdict.until ?? 0, spentUntil)
      if (until !== 0) return { blocked: true, retryAfterMs: until - clock.now() }
      if (locked !== undefined) publish({ event: 'hit', scope: 'account' })
      return { blocked: false, ...(locked === undefined ? {} : { locked: true }), ...(delayMs ? { delayMs } : {}) }
    },

    async record(event) {
      if (!cfg.enabled) return
      const work: Promise<unknown>[] = []
      const address = parseAddress(event.ip)
      if (address !== null && !allowed(address)) {
        const key = banKey(address)
        work.push(
          kv.incr(keys.ipFailures(key), 1, ttl(cfg.ip_window)).then(async (n) => {
            if (n === cfg.ip_threshold) return autoBan(key, n, event)
            // only a refused ban counts on past the threshold; one that went through reset the counter
            if (n % cfg.ip_threshold === 0 && (await kv.get(keys.banRefused(key))) !== null)
              return autoBan(key, n, event)
          }),
        )
      }
      const user = event.username.toLowerCase()
      if (user !== '') {
        const source = sourceOf(event.ip)
        work.push(
          kv.incr(keys.userFailures(user), 1, ttl(cfg.account_window)),
          kv.incr(keys.sourceFailures(user, source), 1, ttl(cfg.account_window)).then((n) => {
            if (n === cfg.account_threshold) return lockSource(user, source, n, event)
          }),
        )
      }
      await settle(`recording an auth failure from ${event.ip || 'unknown'} for ${user || 'no user'}`, work)
    },

    async success(event) {
      if (!cfg.enabled) return
      const user = event.username.toLowerCase()
      const address = parseAddress(event.ip)
      const work: Promise<unknown>[] = []
      if (address !== null && !allowed(address))
        work.push(kv.incr(keys.attempts(banKey(address), Math.floor(clock.now() / 60_000)), -1, { ttl: 120 }))
      if (user !== '')
        work.push(kv.delete(keys.userFailures(user)), kv.delete(keys.sourceFailures(user, sourceOf(event.ip))))
      await settle(`clearing failures of ${user || event.ip}`, work)
    },

    async ban(ipOrCidr, durationMs, reason) {
      const cidr = parseCidr(ipOrCidr)
      if (cidr === null)
        throw new HarakaError('BAN_TARGET', `ban: ${JSON.stringify(ipOrCidr)} is not an address or CIDR`)
      if (isSingleKey(cidr) && allowed(cidr)) throw new HarakaError('BAN_TARGET', `ban: ${ipOrCidr} is allowlisted`)
      const until = clock.now() + durationMs
      if (isSingleKey(cidr)) {
        const entry = await banKeyUntil(banKey(cidr), until, reason)
        log.notice(`ban: banned ${entry.target} for ${formatDuration(durationMs)}: ${reason}`)
        publish({ event: 'banned', scope: 'ip', origin: 'manual' })
        return entry
      }
      const entry = { target: cidrText(cidr), until, reason }
      await updateList(keys.ranges, (entries) => [...entries.filter((e) => e.target !== entry.target), entry])
      log.notice(`ban: banned range ${entry.target} for ${formatDuration(durationMs)}: ${reason}`)
      publish({ event: 'banned', scope: 'range', origin: 'manual' })
      return entry
    },

    async unban(ipOrCidr) {
      const cidr = parseCidr(ipOrCidr)
      if (cidr === null) return false
      let removed = false
      const without = (target: string) => (entries: BanEntry[]) => {
        const kept = entries.filter((e) => e.target !== target)
        removed ||= kept.length < entries.length
        return kept
      }
      if (isSingleKey(cidr)) {
        const key = banKey(cidr)
        removed = await kv.delete(keys.ban(key))
        await Promise.all([
          kv.delete(keys.offences(key)),
          kv.delete(keys.ipFailures(key)),
          kv.delete(keys.banRefused(key)),
        ])
      } else {
        await updateList(keys.ranges, without(cidrText(cidr)))
      }
      if (removed) {
        log.notice(`ban: unbanned ${ipOrCidr}`)
        publish({ event: 'lifted', scope: isSingleKey(cidr) ? 'ip' : 'range' })
      }
      return removed
    },

    async unlock(username) {
      const user = username.toLowerCase()
      const removed = await kv.delete(keys.locks(user))
      await kv.delete(keys.userFailures(user))
      if (removed) {
        log.notice(`ban: unlocked account ${JSON.stringify(user)}`)
        publish({ event: 'lifted', scope: 'account' })
      }
      return removed
    },

    /** Single-key bans oldest first, then ranges; a slot whose ban was lifted or replaced reads its current state. */
    async list() {
      const now = clock.now()
      const [count, ranges] = await Promise.all([kv.get(keys.indexCount), kv.get(keys.ranges)])
      const last = Number(count ?? 0)
      const slots = []
      for (let n = Math.max(1, last - INDEX_LIMIT + 1); n <= last; n++) slots.push(kv.get(keys.indexSlot(n)))
      const targets = new Set((await Promise.all(slots)).filter((t) => t !== null))
      const singles = await Promise.all([...targets].map(async (t) => readEntry(await kv.get(keys.ban(t)))))
      return [...singles, ...readList(ranges)].filter((e): e is BanEntry => e !== undefined && e.until > now)
    },
  }
}
