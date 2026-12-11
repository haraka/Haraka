# @haraka/shaping-cluster

Outbound traffic shaping state shared by several Haraka hosts. It implements `@haraka/outbound`'s `ShapingBackend` on
Redis or Valkey, and holds the `ClusterShapingBackend` that `@haraka/postgres` runs on PostgreSQL or YugabyteDB, so an
automated backoff one host triggers (a provider answering `421 4.7.28`) slows every host of the cluster. The server
uses it when `outbound.ini [shaping] backend = redis`, or `postgres` with `@haraka/postgres` installed.

## What it does

- Each host's coordinator (the supervisor with `smtp.ini nodes > 0`, else the process itself) reports rule matches
  into the store and reads the live overrides from it; its workers get them over IPC as before.
- Matches are counted per rule, source and site in the rule's window across all hosts. When a rule fires, the override
  is written with the same rules as the in-memory coordinator: matches while it is live, or from attempts started
  before it, do not count, and a repeat within one duration after it ended doubles its duration, up to 8 times. Two
  hosts firing the same rule together fire it once.
- `suspend_source` (source quarantine) counts a source's matches at every site together and suspends it everywhere.
- Overrides are read every `pollMs` (1 s): the store holds a handful of them. An override is deleted one duration
  after it ended (until then a repeat escalates).
- A host that cannot reach the store keeps its last overrides until they end, and logs and drops its reports.
- Warm-up sends are counted per source, UTC hour and day across all hosts: a grant is counted at once and atomically,
  so the hosts together never exceed a cap. A host that cannot reach the store grants none (its warm-up sources wait).
  Counts are kept an hour past their period, so a host whose clock runs ahead cannot end another host's period early.

### Redis and Valkey

- Keys under `prefix`: a sorted set of match times per rule, source and site (`<prefix>hits:<id>`, expiring one
  window after its last match), one hash of the overrides (`<prefix>overrides`), and warm-up counters per source
  (`<prefix>warmup:<source>:h<hour>` and `:d<day>`, expiring an hour after their period). A Lua script counts each
  match, so counting is exact; overrides and warm-up counts are written by compare-and-swap.
- Commands go through `@haraka/redis`'s `createRedisClient`: one connection, made again on the first command after it
  drops. One endpoint only: no Redis Cluster, Sentinel or TLS (`rediss://` is refused). Needs `EVAL` (Redis 2.6+, any
  Valkey); a Redis ACL user needs `+eval +hgetall +zadd +zremrangebyscore +zcard +pexpire +del +hget +hset +hdel +get
  +incrby`.

## Public API

- `createRedisShapingBackend(options)` → `RedisShapingBackend`; options `url` (`redis://[user:pass@]host[:port][/db]`)
  or `host`, `port`, `username`, `password`, `db`; `prefix` (`haraka:shaping:`).
- It is a `ClusterShapingBackend` (a `ShapingBackend`, with `ready` and `ended`) and takes `pollMs` (1000), `now`,
  `log`. `ClusterShapingBackend` takes any `ShapingStore`; `@haraka/postgres`'s `createPostgresShapingBackend` is one.

## Configuration

`outbound.ini [shaping]`: `backend = postgres` or `redis`, `url`, `schema` (postgres), `prefix` (redis), `poll` (see
`@haraka/outbound`).

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/outbound` (the `ShapingBackend` types and the coordinator's rules),
  `@haraka/redis`.
- Used by: `haraka` (`outbound.ini [shaping] backend = redis`), `@haraka/postgres` (`backend = postgres`).

## Tests

```sh
node --test packages/services/shaping-cluster/test/*.test.ts     # valkey/valkey in Docker
```

`shapingStoreConformance` (`conformance/outbound/shaping-kit.ts`) runs against this store and `@haraka/postgres`'s: hosts counting together,
escalation and expiry, one firing per burst over every host, the window, quarantine, shared warm-up caps, a host clock
ahead, a second OS process, separate clusters, dropped connections and an unreachable server. Redis adds key expiry and
compare-and-swaps that keep losing.
