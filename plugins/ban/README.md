# @haraka/ban

Auto-ban on authentication failures: per IP (IPv6 per /64) and per account, counted in a shared key-value store so
every process using one Redis/Valkey sees the same counts and bans. `@haraka/auth`'s service creates it in the server
process and provides it as `banServiceRef`; SMTP, IMAP and POP3 consult it at connect and SASL consults it on every
attempt.

## What it does

- Counts failures per IP (IPv4 address or IPv6 /64; IPv4-mapped IPv6 counts as IPv4) over `ip_window` and bans at
  `ip_threshold`. The first ban lasts `ban_duration`; each repeat offence within `repeat_window` doubles it, up to
  `max_ban`.
- Counts failures per account (username lower-cased) over `account_window` and locks the account for `account_lock`
  at `account_threshold`.
- A success clears the account's counter (the IP's stays).
- The allowlist is never counted or banned.
- Admin bans of an address or a CIDR range, `unban` (also forgets the address's failures and offences), `unlock`, and
  `list` of active bans.
- Reads fail open: when the KV store is unreachable nothing is banned or locked, and a warning is logged.
- Key-value stores: an in-memory store with TTLs (one process) and Redis/Valkey over `@haraka/redis`, which reconnects
  with backoff (atomic increment with TTL in one `EVAL`).

## Public API

- `banServiceRef` (`ban.service`), `createBanService({ kv, log, clock?, config? })` → `BanService`: `isBanned(ip)`,
  `check(ip, username)`, `record(failure)`, `success(attempt)`, `ban(ipOrCidr, ms, reason)`, `unban`, `unlock`,
  `list`. It satisfies `@haraka/auth`'s `AuthThrottle` structurally.
- `createMemoryKv(clock?, sweepMs?, maxEntries?)` (FIFO-evicted cap, default 100,000), `createRedisKv({ url | host, port, username?, password?, db?, log })`
  (`redis://` only).
- `banConfigShape`, `banConfigSchema`, `banConfigDefaults`.
- Address helpers: `parseAddress`, `parseCidr`, `contains`, `banKey`, `cidrText`, `isSingleKey`; `formatDuration`,
  `systemClock`.

## Configuration

`ban.ini` (loaded by `@haraka/auth`'s service):

| Key | Default |
| --- | --- |
| `[main] enabled` | `true` |
| `[main] ip_window` | `10m` |
| `[main] ip_threshold` | `10` |
| `[main] ban_duration` | `15m` |
| `[main] max_ban` | `24h` |
| `[main] repeat_window` | `24h` |
| `[main] account_window` | `1h` |
| `[main] account_threshold` | `30` |
| `[main] account_lock` | `15m` |
| `[main] allowlist` | `127.0.0.0/8,::1` (replaced when set) |
| `[main] key_prefix` | `ban:` |

The KV store is chosen in `auth.ini [kv]` (see `@haraka/auth`).

## Standards

- RFC 6177 (a /64 is the smallest end-site assignment), RFC 4291 §2.5.5.2, RFC 5952.
- Redis RESP2.

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config/schema`, `@haraka/redis`.
- Used by: `auth` (creates and provides it), `haraka` (SMTP connect check), `imap`, `pop3`.

## Tests

```sh
node --test 'plugins/ban/test/**/*.test.ts'   # redis-kv.test.ts starts and removes a valkey/valkey container (Docker)
```

## Limits and gaps

- `list()` is best-effort: two processes banning at once can drop an entry from the index (the ban still holds); the
  index keeps at most 10,000 entries. The `ranges` key has the same race, and there it decides the ban.
- A failure recorded while the IP is already banned still counts toward the next, doubled ban.
- `haraka:ban` diagnostics: each ban, lock, lift and refusal by scope (`ip`, `range`, `account`) and origin (`auto`, `manual`), for the metrics (docs/METRICS.md); a KV outage logs one warning per lookup.
- One Redis endpoint: no Cluster, Sentinel or TLS (`rediss://` is refused).
