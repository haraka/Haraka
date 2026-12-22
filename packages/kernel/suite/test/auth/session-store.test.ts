import assert from 'node:assert/strict'
import net from 'node:net'
import { describe, test } from 'node:test'
import { createMemoryKv } from 'haraka/ban'
import { createRedisKv } from '../../../haraka/src/ban/redis-kv.ts'
import { createLogger, type KeyValueStore, kvTtl, type PrincipalId } from 'haraka/core'
import { MAX_SESSIONS, SessionStore, SqlKeyValueStore } from '#auth'
import { fixture } from './support.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const START = 1_800_000_000_000

let now = START

/** A fresh directory and clock per test: the session index belongs to the principal. */
async function env() {
  now = START
  const f = await fixture({ now: () => now })
  return { f, close: () => f.close() }
}

const lifetimes = { idleMs: 8 * HOUR, absoluteMs: 30 * DAY, rememberIdleMs: 30 * DAY, rememberAbsoluteMs: 180 * DAY }
const identity = (principal: PrincipalId) => ({
  principal,
  username: 'alice',
  credential: 'password' as const,
  mechanism: 'PASSWORD',
})
const signIn = (principal: PrincipalId, store: SessionStore, remember: boolean, kind: 'cookie' | 'bearer' = 'cookie') =>
  store.create(identity(principal), kind, undefined, undefined, undefined, remember)

describe('MAX_SESSIONS ends the least recently used session', () => {
  test('a session used today outlives the newer ones that nobody used again', async () => {
    const { f, close } = await env()
    const store = new SessionStore({ kv: new SqlKeyValueStore(f.db, () => now), ...lifetimes, now: () => now })
    const phone = await signIn(f.alice.id, store, true)
    const others: string[] = []
    for (let i = 0; i < MAX_SESSIONS - 1; i++) {
      now += HOUR
      others.push((await signIn(f.alice.id, store, true)).token)
    }
    // the phone is used every day for a fortnight, the others never again
    for (let day = 3; day <= 14; day++) {
      now = START + day * DAY
      assert.ok(await store.get(phone.token), `day ${day}`)
    }
    now += HOUR
    await signIn(f.alice.id, store, true)
    await signIn(f.alice.id, store, true)
    assert.ok(await store.get(phone.token, undefined, false), 'the oldest by creation is the one in daily use')
    const gone = await Promise.all(others.map(async (t) => (await store.get(t, undefined, false)) === null))
    assert.deepEqual(
      gone.flatMap((g, i) => (g ? [i] : [])),
      [0, 1],
      'the two least recently used went',
    )
    await close()
  })

  test('a burst of sign-ins nobody uses ends the oldest of them, never the session in daily use', async () => {
    const { f, close } = await env()
    const store = new SessionStore({ kv: new SqlKeyValueStore(f.db, () => now), ...lifetimes, now: () => now })
    const phone = await signIn(f.alice.id, store, true)
    now += 3 * DAY
    assert.ok(await store.get(phone.token), 'used this morning')
    now += 5 * HOUR
    const burst = []
    for (let i = 0; i < MAX_SESSIONS + 10; i++) {
      now += MIN
      burst.push((await signIn(f.alice.id, store, true)).token)
    }
    assert.ok(await store.get(phone.token, undefined, false), 'the phone is older in use than every burst session')
    const gone = await Promise.all(burst.map(async (t) => (await store.get(t, undefined, false)) === null))
    assert.deepEqual(
      gone.flatMap((g, i) => (g ? [i] : [])),
      [...Array(11).keys()],
      'the 11 oldest of the burst went',
    )
    await close()
  })

  test('25 sign-ins from other devices log nobody out', async () => {
    const { f, close } = await env()
    const store = new SessionStore({ kv: new SqlKeyValueStore(f.db, () => now), ...lifetimes, now: () => now })
    const phone = await signIn(f.alice.id, store, true)
    now += HOUR
    assert.ok(await store.get(phone.token))
    const others = []
    for (let i = 0; i < 25; i++) others.push(await signIn(f.alice.id, store, false))
    assert.ok(await store.get(phone.token))
    for (const o of others) assert.ok(await store.get(o.token))
    await close()
  })

  test('the list holds MAX_SESSIONS live sessions after more were opened', async () => {
    const { f, close } = await env()
    const store = new SessionStore({ kv: new SqlKeyValueStore(f.db, () => now), ...lifetimes, now: () => now })
    for (let i = 0; i < MAX_SESSIONS + 10; i++) {
      now += MIN
      await signIn(f.alice.id, store, i % 2 === 0)
    }
    assert.equal((await store.list(f.alice.id)).length, MAX_SESSIONS)
    await close()
  })

  test('bearer sessions have their own limit: a script signing in over and over keeps no browser out', async () => {
    const { f, close } = await env()
    const store = new SessionStore({ kv: new SqlKeyValueStore(f.db, () => now), ...lifetimes, now: () => now })
    const phone = await signIn(f.alice.id, store, true)
    for (let i = 0; i < MAX_SESSIONS * 2; i++) {
      now += MIN
      await signIn(f.alice.id, store, false, 'bearer')
    }
    assert.ok(await store.get(phone.token))
    const live = await store.list(f.alice.id)
    assert.equal(live.filter((s) => s.session.kind === 'bearer').length, MAX_SESSIONS)
    assert.equal(live.filter((s) => s.session.kind === 'cookie').length, 1)
    await close()
  })
})

describe('the KV never drops a live session', () => {
  test('SQL: a 120-day remembered session used every 20 days survives the sweep; its index lives as long', async () => {
    const { f, close } = await env()
    const kv = new SqlKeyValueStore(f.db, () => now)
    const store = new SessionStore({ kv, ...lifetimes, now: () => now })
    const { token } = await signIn(f.alice.id, store, true)
    const index = `auth:sessions:${f.alice.id}`
    for (let day = 20; day <= 120; day += 20) {
      now = START + day * DAY
      await kv.sweep()
      assert.ok(await store.get(token), `day ${day}`)
      assert.ok(await kv.get(index), `the index on day ${day}, past the 30-day absolute`)
    }
    now = START + 181 * DAY
    assert.ok((await kv.sweep()) > 0)
    assert.equal(await kv.get(index), null)
    await close()
  })

  for (const backend of ['SQL', 'memory'] as const) {
    test(`${backend} KV: a remembered session used every 10 days lives 170 days on the KV's own expiry`, async () => {
      const { f, close } = await env()
      const mem = createMemoryKv({ now: () => now, monotonic: () => now })
      try {
        const kv = backend === 'SQL' ? new SqlKeyValueStore(f.db, () => now) : mem
        const store = new SessionStore({ kv, ...lifetimes, now: () => now })
        const { token } = await signIn(f.alice.id, store, true)
        for (let day = 10; day <= 170; day += 10) {
          now = START + day * DAY
          assert.ok(await store.get(token), `day ${day}`)
        }
      } finally {
        mem.close()
        await close()
      }
    })
  }
})

/** What every backend is given: each `set` of a session row, with its TTL, as the store wrote it. */
interface Write {
  readonly key: string
  readonly value: string
  readonly ttlSeconds: number
  readonly at: number
}

function recording(kv: KeyValueStore): { kv: KeyValueStore; writes: Write[] } {
  const writes: Write[] = []
  return {
    writes,
    kv: {
      get: (k, s) => kv.get(k, s),
      incr: (k, by, w, s) => kv.incr(k, by, w, s),
      delete: (k, s) => kv.delete(k, s),
      async set(key, value, write, signal) {
        if (key.startsWith('auth:session:'))
          writes.push({ key, value, ttlSeconds: kvTtl(write) ?? Number.POSITIVE_INFINITY, at: now })
        return kv.set(key, value, write, signal)
      },
    },
  }
}

/** Creates, uses, re-authenticates and keeps (a password change) sessions of both kinds at several ages. */
async function lifeOfSessions(principal: PrincipalId, kv: KeyValueStore) {
  const { kv: spy, writes } = recording(kv)
  const store = new SessionStore({ kv: spy, ...lifetimes, now: () => now })
  for (const remember of [false, true]) {
    const { token } = await signIn(principal, store, remember)
    for (const step of [2 * HOUR, 7 * HOUR, 2 * DAY, 20 * DAY, 100 * DAY, 60 * DAY]) {
      now += step
      if ((await store.get(token)) === null) break
      await store.reauthenticated(token)
      await store.revokeAll(principal, token)
    }
  }
  return { writes, store }
}

/** A write's TTL covers what the store itself still accepts after it: the session's end, counted from the write. */
function assertCovers(writes: readonly Write[], store: SessionStore) {
  assert.ok(writes.length > 8)
  for (const w of writes) {
    const session = JSON.parse(w.value)
    const writtenAt = w.at
    const remaining = store.endsAt(session).at - writtenAt
    assert.ok(w.ttlSeconds * 1000 >= remaining, `ttl ${w.ttlSeconds} s < ${remaining / 1000} s left (${w.value})`)
  }
}

describe('the TTL written for a session row is never shorter than its remaining life', () => {
  test('SQL KV', async () => {
    const { f, close } = await env()
    const { writes, store } = await lifeOfSessions(f.alice.id, new SqlKeyValueStore(f.db, () => now))
    assertCovers(writes, store)
    await close()
  })

  test('memory KV', async () => {
    const { f, close } = await env()
    const mem = createMemoryKv({ now: () => now, monotonic: () => now })
    try {
      const { writes, store } = await lifeOfSessions(f.alice.id, mem)
      assertCovers(writes, store)
    } finally {
      mem.close()
      await close()
    }
  })

  test('Redis KV: the SET command sent over the wire', async () => {
    const { f, close } = await env()
    const redis = await fakeRedis()
    const kv = createRedisKv({
      port: redis.port,
      host: '127.0.0.1',
      log: createLogger({ sinks: [] }, { scope: 'boot' }),
    })
    try {
      const { writes, store } = await lifeOfSessions(f.alice.id, kv)
      assertCovers(writes, store)
      const onTheWire = redis.sets.filter((s) => s.key.startsWith('auth:session:'))
      assert.deepEqual(
        onTheWire.map((s) => s.ex),
        writes.map((w) => Math.max(1, Math.ceil(w.ttlSeconds))),
      )
    } finally {
      await kv.close()
      await redis.close()
      await close()
    }
  })
})

/** Just enough Redis to carry a SessionStore: GET, SET [EX], DEL and the INCRBY+EXPIRE script, over RESP. */
async function fakeRedis() {
  const data = new Map<string, string>()
  const sets: { key: string; ex: number | undefined }[] = []
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const args = parseCommand(buf)
        if (!args) return
        buf = buf.subarray(args.length)
        socket.write(answer(args.words))
        if (args.words[0]?.toUpperCase() === 'QUIT') socket.end()
      }
    })
  })
  const answer = (w: string[]): string => {
    const [cmd, key = '', a = '', b = '', c = ''] = w
    switch (cmd?.toUpperCase()) {
      case 'GET':
        return data.has(key) ? `$${Buffer.byteLength(data.get(key) as string)}\r\n${data.get(key)}\r\n` : '$-1\r\n'
      case 'SET':
        data.set(key, a)
        sets.push({ key, ex: b.toUpperCase() === 'EX' ? Number(c) : undefined })
        return '+OK\r\n'
      case 'QUIT':
        return '+OK\r\n'
      case 'DEL':
        return `:${data.delete(key) ? 1 : 0}\r\n`
      case 'INCRBY': {
        const next = Number(data.get(key) ?? 0) + Number(a)
        data.set(key, String(next))
        return `:${next}\r\n`
      }
      case 'EVAL': {
        const target = w[3] as string
        const next = Number(data.get(target) ?? 0) + Number(w[4])
        data.set(target, String(next))
        return `:${next}\r\n`
      }
      default:
        return '-ERR unknown\r\n'
    }
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as net.AddressInfo).port,
    sets,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** One complete RESP array of bulk strings at the start of `buf`, or null. */
function parseCommand(buf: Buffer): { words: string[]; length: number } | null {
  const text = buf.toString('latin1')
  const head = /^\*(\d+)\r\n/.exec(text)
  if (!head) return null
  let at = head[0].length
  const words: string[] = []
  for (let i = 0; i < Number(head[1]); i++) {
    const len = /^\$(\d+)\r\n/.exec(text.slice(at))
    if (!len) return null
    const start = at + len[0].length
    const end = start + Number(len[1])
    if (text.length < end + 2) return null
    words.push(buf.subarray(start, end).toString('utf8'))
    at = end + 2
  }
  return { words, length: at }
}
