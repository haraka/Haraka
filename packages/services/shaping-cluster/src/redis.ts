import { randomBytes } from 'node:crypto'
import { createRedisClient, type RedisClient, type RedisEndpointOptions } from '@haraka/redis'
import {
  alreadyFired,
  fireOverride,
  forgotten,
  overrideId,
  type ShapingEvent,
  type ShapingOverride,
  type WarmupRequest,
  warmupGrant,
  warmupPeriods,
} from '@haraka/outbound'
import { type ClusterShapingOptions, ClusterShapingBackend, type ShapingStore, WARMUP_SKEW_MS } from './backend.ts'

export interface RedisShapingOptions extends ClusterShapingOptions, RedisEndpointOptions {
  /** Prefix of its keys (default `haraka:shaping:`): clusters sharing one Redis need different prefixes. */
  readonly prefix?: string
}

/**
 * Counts one match in the sorted set KEYS[1] (score: the time) and, when the rule fires, empties it and returns the
 * override stored under ARGV[6] in the hash KEYS[2] ('' when none); nil while below the threshold. The set expires one
 * window after its last match.
 */
const COUNT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
if redis.call('ZCOUNT', KEYS[1], '-inf', ARGV[2]) < tonumber(ARGV[5]) then return false end
redis.call('DEL', KEYS[1])
return redis.call('HGET', KEYS[2], ARGV[6]) or ''
`

/** Sets field ARGV[1] of hash KEYS[1] to ARGV[3] ('' deletes it) if it still holds ARGV[2]; else returns what it holds. */
const SWAP = `
local held = redis.call('HGET', KEYS[1], ARGV[1]) or ''
if held ~= ARGV[2] then return held end
if ARGV[3] == '' then redis.call('HDEL', KEYS[1], ARGV[1]) else redis.call('HSET', KEYS[1], ARGV[1], ARGV[3]) end
return 1
`

/**
 * Adds ARGV[3] to the counters KEYS[1] (the hour's) and KEYS[2] (the day's) if they still hold ARGV[1] and ARGV[2],
 * each then expiring `WARMUP_SKEW_MS` after the end of its period (ARGV[4], ARGV[5] ms from now); else returns what
 * they hold.
 */
const ADD = `
local h = tonumber(redis.call('GET', KEYS[1]) or '0')
local d = tonumber(redis.call('GET', KEYS[2]) or '0')
if h ~= tonumber(ARGV[1]) or d ~= tonumber(ARGV[2]) then return {h, d} end
if ARGV[3] == '0' then return 1 end
redis.call('INCRBY', KEYS[1], ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
redis.call('INCRBY', KEYS[2], ARGV[3])
redis.call('PEXPIRE', KEYS[2], ARGV[5])
return 1
`

/** Hosts writing the same key at once each retry once per other host's write; more means something is wrong. */
const MAX_SWAPS = 8
const HOUR = 3_600_000
const DAY = 86_400_000

/**
 * Redis or Valkey: per override id a sorted set of match times (`<prefix>hits:<id>`), one hash of the overrides
 * (`<prefix>overrides`, id → JSON), and per source a counter of warm-up sends for the hour and the day
 * (`<prefix>warmup:<source>:h<n>`, `:d<n>`). Each match is counted by one script, so counting is exact; overrides and
 * warm-up counts are written by compare-and-swap, so two hosts writing at once both count.
 */
class RedisShapingStore implements ShapingStore {
  readonly #client: RedisClient
  readonly #prefix: string
  readonly #overrides: string

  constructor(options: RedisShapingOptions) {
    this.#client = createRedisClient(options)
    this.#prefix = options.prefix ?? 'haraka:shaping:'
    this.#overrides = `${this.#prefix}overrides`
  }

  /** 1 when swapped, else the data the field holds now. */
  async #swap(id: string, held: string, next: string): Promise<1 | string> {
    return (await this.#client.command(['EVAL', SWAP, '1', this.#overrides, id, held, next])) as 1 | string
  }

  async report(e: ShapingEvent, now: number): Promise<boolean> {
    const id = overrideId(e)
    const parse = (held: string | null) => (held ? (JSON.parse(held) as ShapingOverride) : undefined)
    if (alreadyFired(e, parse((await this.#client.command(['HGET', this.#overrides, id])) as string | null), now))
      return false
    const member = `${now}:${randomBytes(6).toString('hex')}`
    const args = [String(now - e.windowMs), String(now), member, String(Math.max(1, e.windowMs)), String(e.threshold)]
    const hits = `${this.#prefix}hits:${id}`
    let held = (await this.#client.command(['EVAL', COUNT, '2', hits, this.#overrides, ...args, id])) as string | null
    if (held === null) return false
    for (let attempt = 1; ; attempt++) {
      const before = parse(held)
      // another host fired the rule since the check above
      if (alreadyFired(e, before, now)) return false
      const swapped = await this.#swap(id, held, JSON.stringify(fireOverride(e, before, now)))
      if (swapped === 1) return true
      if (attempt >= MAX_SWAPS) throw new Error(`override ${id} changed ${attempt} times while being written`)
      held = swapped
    }
  }

  async set(o: ShapingOverride): Promise<void> {
    await this.#client.command(['HSET', this.#overrides, o.id, JSON.stringify(o)])
  }

  async clear(id: string): Promise<ShapingOverride | null> {
    await this.#client.command(['DEL', `${this.#prefix}hits:${id}`])
    const held = (await this.#client.command(['HGET', this.#overrides, id])) as string | null
    if (held === null) return null
    await this.#swap(id, held, '')
    return JSON.parse(held) as ShapingOverride
  }

  async warmup(request: WarmupRequest, now: number): Promise<{ hour: number; day: number }> {
    const { hour, day } = warmupPeriods(now)
    const keys = [`${this.#prefix}warmup:${request.source}:h${hour}`, `${this.#prefix}warmup:${request.source}:d${day}`]
    const ttl = [(hour + 1) * HOUR, (day + 1) * DAY].map((end) => String(end - now + WARMUP_SKEW_MS))
    let before = { hour: 0, day: 0 }
    for (let attempt = 1; ; attempt++) {
      const granted = String(warmupGrant(request, before, now).granted)
      const args = [String(before.hour), String(before.day), granted, ...ttl]
      const added = (await this.#client.command(['EVAL', ADD, '2', ...keys, ...args])) as 1 | [number, number]
      if (added === 1) return before
      if (attempt >= MAX_SWAPS) throw new Error(`warm-up count of ${request.source} changed ${attempt} times`)
      before = { hour: added[0], day: added[1] }
    }
  }

  async poll(now: number): Promise<ShapingOverride[]> {
    const flat = (await this.#client.command(['HGETALL', this.#overrides])) as string[]
    const all: ShapingOverride[] = []
    for (let i = 1; i < flat.length; i += 2) {
      const data = flat[i] as string
      const o = JSON.parse(data) as ShapingOverride
      // a host that re-fired the rule meanwhile wrote other data, which stays
      if (forgotten(o, now)) await this.#swap(o.id, data, '')
      all.push(o)
    }
    return all
  }

  end(): Promise<void> {
    return this.#client.close()
  }
}

/** The cluster backend on Redis or Valkey (one endpoint: no Cluster or Sentinel). */
export class RedisShapingBackend extends ClusterShapingBackend {
  constructor(options: RedisShapingOptions) {
    super(new RedisShapingStore(options), options)
  }
}

export function createRedisShapingBackend(options: RedisShapingOptions): RedisShapingBackend {
  return new RedisShapingBackend(options)
}
