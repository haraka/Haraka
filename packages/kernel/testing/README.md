# @haraka/testing

The test kit, built on the real core and compat layer: `createTestKernel` for native plugins, and a drop-in
`haraka-test-fixtures` for v3 plugin suites. It runs only in tests; no server process loads it.

## What it does

- `createTestKernel`: a kernel over a hook table and plugin definitions with real chains, policy, deadlines and
  `on_error`; in-memory sessions and transactions in the core shapes; injected services (DNS, clocks, stores); every
  log line captured as JSON for `tools/log-ids`. Their results stores are haraka-results, as in production.
- `@haraka/testing/fixtures`: a drop-in for `@haraka/test-fixtures` 3.1 and 2 and `haraka-test-fixtures` 1.7.2 (every export: `connection`, `transaction`,
  `plugin`, `logger`, `dns`, `helpers`, `hooks`, `assertions`, `line_socket`, `stub`, `util_hmailitem`, `results`) on
  `haraka/v3`'s `Connection`, `Transaction`, `Plugin` and logger. A plugin's own suite runs on v4 with the
  package [`@haraka/v3-test-fixtures`](../v3-test-fixtures/README.md) installed under the name the suite loads
  (`@haraka/test-fixtures` or `haraka-test-fixtures`).
- `HARAKA_TEST_KIT=runner` routes each 3.x hook through the production `HookRunner`, so a throw or rejection follows
  `on_error` (`HARAKA_TEST_ON_ERROR=tempfail|continue`, default `tempfail`) as in a server.

## Public API

- `createTestKernel(options)` → `TestKernel` (`kernel`, `services`, `log`, `lines`, `session(opts?)`,
  `transaction(session, opts?)`, `sessionOf(txn)`).
- `bounded(promise, what, timeoutMs?)`, `waitFor(check, what, { timeoutMs, intervalMs }?)`,
  `waitForEvent(emitter, event, timeoutMs?)`: waits whose deadline is only the failure bound (default 15 s); a
  timeout rejects naming `what`.
- `createResultStore(log)`: a haraka-results store logging through a core [`Logger`](../../../docs/reference/generated/objects.md#logger).
- `closedPort()`: a loopback port that refuses connections until the process exits; no OS-chosen listener can
  take it. Not a port to bind: use a released port for that.
- Types: `TestKernelOptions`, `KitPlugin`, `SessionOptions`, `WaitOptions`.
- `@haraka/testing/fixtures`: the fixtures, as the CommonJS export `module.exports`.

## Configuration

None. Environment: `HARAKA_TEST_KIT`, `HARAKA_TEST_ON_ERROR`.

## Standards

The `@haraka/test-fixtures` 3.1 API (its responders, `Connection.fail()`, and the promises of `end_data`, `init_transaction`
and the message stream), and `haraka-test-fixtures` 1.7.2's `util_hmailitem`.

## Depends on / used by

- Depends on: `@haraka/email-address`, `@haraka/constants`, `@haraka/results`, `ipaddr.js`; `haraka` as a peer (its
  `haraka/core`, `haraka/v3`, `haraka/wire`), which npm installs beside it.
- Used by (tests only): `deliver`, `legacy`, `mailauth`, `outbound`, `rspamd`; `v3-test-fixtures` re-exports the
  fixtures.

## Tests

```sh
node --test 'packages/kernel/testing/test/**/*.test.ts'
```

The org plugin suites were run against the drop-in with both `on_error` modes.

## Limits and gaps

None.
