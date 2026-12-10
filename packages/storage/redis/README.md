# @haraka/redis

A small Redis and Valkey client over `node:net`: RESP2 encoding and parsing, and commands with replies. Used by
`@haraka/notify` (pub/sub), `@haraka/shaping-cluster` (shaping state) and `@haraka/ban` (its key-value store).

## What it does

- `createRedisClient`: one connection, made on the first command and again on the first command after it drops (no
  reconnect loop or queue: a command while Redis is down fails at once). With `reconnect`, it connects at once and
  again after each drop, backing off from `minDelayMs` (100) doubling to `maxDelayMs` (5000); a command while it is
  down between attempts fails at once. Replies are matched to commands in order, so commands pipeline. AUTH and
  SELECT run first on each connection and commands wait for them; a refused one fails them with its error. A command
  in flight when the connection drops fails: whether Redis applied it is unknown. An unrequested reply or a protocol
  violation drops the connection.
- A reply, or the bytes buffered for one, is at most 16 MiB; a larger one is a protocol violation.
- `redisEndpoint`: host, port, user, password and database from a `redis://` URL or options. Any other scheme
  (`rediss://`, TLS) is refused: the client would send the password unencrypted.

## Public API

- `createRedisClient({ url | host, port, username?, password?, db?, reconnect?, logger?, logPrefix? })` → `RedisClient`:
  `command(args)` resolves with the reply (rejects with `RespError` for the command's error reply, else with an
  `Error`), `close()` (fails the commands in flight), `quit()` (QUIT after them). `logger` gets connects, drops and
  their causes, each line starting with `logPrefix` (default `redis`).
- `redisEndpoint(opts)`, `RedisEndpointOptions`, `RedisClientOptions`, `RedisLog`.
- `encodeCommand(args)`, `createRespParser()`, `RespError`, `RespValue`.

## Configuration

None read by the package.

## Standards

- Redis RESP2; works with Valkey.

## Depends on / used by

- Depends on: nothing.
- Used by: `@haraka/notify`, `@haraka/shaping-cluster`, `@haraka/ban`.

## Tests

```sh
node --test 'packages/storage/redis/test/*.test.ts'   # starts and removes a valkey/valkey container (Docker)
```

## Limits and gaps

- One endpoint: no TLS, Redis Cluster or Sentinel. RESP3 is not negotiated.
