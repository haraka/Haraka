# @haraka/notify

`Notifier` drivers for `@haraka/store`. Beacons only ("account X changed up to MODSEQ m"); subscribers pull details
with `changesSince`. IMAP and JMAP sessions subscribe through `AccountStore.watch`. The
server's `store` service selects `in-process` or `postgres` (store-postgres's LISTEN/NOTIFY notifier); the IPC and
Redis drivers here are for embedders and multi-process setups; with `smtp.ini nodes > 0` the server's supervisor runs
the IPC hub and each worker's `in-process` notifier is an IPC client.

## What it does

| Driver | Use |
| --- | --- |
| `createInProcessNotifier()` | single process (re-exported from `@haraka/store`) |
| `createIpcNotifierHub({ socketPath })` + `createIpcNotifier({ socketPath })` | one node: one process runs the hub, each process a client |
| `createRedisNotifier({ url })` | a cluster: Redis or Valkey pub/sub, one channel per account |

- IPC wire format: newline-delimited JSON over a unix socket; `modseq` is a decimal string. Clients subscribe per
  account, so the hub forwards only relevant beacons; clients filter by `MailboxSet` with `beaconMatches`.
- Redis: `@haraka/redis`'s RESP2 over `node:net`, one connection for PUBLISH and one for SUBSCRIBE. A URL other than
  `redis://` (such as `rediss://`, TLS) is refused.
- Both reconnect with exponential backoff and resubscribe. `publish` never throws; while disconnected, frames wait in a
  bounded queue (`queueLimit`, default 10 000, oldest dropped). The Redis notifier's frames also wait on a new
  connection until Redis answers its AUTH (or PING without a password).

### Resync beacons

When the hub or Redis confirms an account's subscription (on the first subscription of that account in a process,
and again after every reconnect) each listener of that account gets a resync beacon:
`{ account, mailbox: null, modseq: 0n, types: [] }` (`isResyncBeacon`). Beacons may have been missed before it, so
the listener must pull `changesSince` from its last known MODSEQ.

A frame written into a connection just before it breaks is lost. When the subscriber's connection broke too, its
resync covers it; a publisher-only break (the hub or Redis stays up) can lose that one beacon.

## Public API

- `createInProcessNotifier()` (re-exported from `@haraka/store`).
- `createIpcNotifierHub({ socketPath })` → `IpcNotifierHub`; a live socket path is refused, a stale one replaced.
- `createIpcNotifier({ socketPath, queueLimit?, minDelayMs?, maxDelayMs? })`.
- `createRedisNotifier({ url | host, port, username?, password?, channelPrefix?, queueLimit?, onError?, minDelayMs?,
  maxDelayMs?, pingMs? })`; channel = `channelPrefix` (default `haraka:beacon:`) + account id. Each connection sends
  PING every `pingMs` (default 10 000); one that left the last PING unanswered is dropped and reconnected, so a
  connection a proxy or NAT dropped without closing it resubscribes.
- `resyncBeacon`, `isResyncBeacon` (re-exported from `@haraka/store`).
- Reconnect backoff (`RetryOptions`): `minDelayMs` 50, doubling to `maxDelayMs` 5000, with jitter.

## Configuration

None read by the package. `store.ini [main] notifier` does not select `redis` or `ipc`; a plugin can register them
through `storeDriversExtensionPoint`.

## Standards

- Redis RESP2 (PUBLISH, SUBSCRIBE, AUTH); works with Valkey.

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/redis`, `@haraka/store`.
- Used by: no workspace package.

## Tests

```sh
node --test 'packages/storage/notify/test/**/*.test.ts'   # Redis tests start and remove a valkey/valkey container (Docker)
node --test test/conformance/notifier-kit.test.ts
```

`notifierConformance` (`conformance/store/notifier-kit.ts`) runs against the in-process, IPC and Redis drivers.

## Limits and gaps

- No backpressure on slow hub clients.
- No `rediss://` (TLS), Redis Cluster or Sentinel.
- The drivers do not log; Redis errors go to `onError`.
- `redis` and `ipc` are not built-in `store.ini` choices.
