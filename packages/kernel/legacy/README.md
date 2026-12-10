# @haraka/legacy

Runs Haraka v3 plugins unchanged on v4: the v3 hook runner, the compat `Connection`/`Transaction`/`Plugin` objects,
the v3 logger and the bridge that makes a v3 plugin a kernel plugin. The server process loads v3 plugins through it
whenever `config/plugins` names one; it also carries Haraka v3.4.2's bundled plugins as files.

## What it does

- `HookRunner`: a port of v3's `plugins.js` hook loop: v3 return codes and `next()` arguments (including extra args),
  HOOK_NEXT, the `deny` detour, per-plugin `on_error` (default tempfail; `log` crashes stay CONT) and `<name>.timeout`.
- Bridge: `legacyDefinition` turns a v3 plugin into a kernel definition, interleaved with native plugins in
  `config/plugins` order; `legacyDecision` maps `{retval, msg}` to a decision with v3's default codes (DENY 550, 554 at
  connect and data; DENYSOFT 450, 451 from DATA on).
- Compat surfaces: `Connection` and `Transaction` with v3's fields, `notes`, `results`, `message_stream` (including
  `unpipe`), v3 address shapes (`LegacyAddress`), and an `outbound` shim whose `send_email` reaches the v4 queue
  (`send_trans_email` keeps the transaction notes). `haraka-email-message` loads with the first transaction, so a
  process that handles no message (the CLI's help, version and queue flags) prints nothing of its own.
- `HMailItem`: v3's hmail for outbound hooks over one delivery attempt (`todo.domain`, `mail_from`, `rcpt_to`,
  haraka-notes `notes`, `queue_time`, `uuid`; `num_failures`, `filename`; `path` is null), with the v3 params of
  `deferred`, `bounce` and `delivered`, and `mxHosts` for `get_mx` answers (through haraka-net-utils `HarakaMx`).
- Plugin loader: plain v3 files and npm packages (`require`), subdirectory and scoped names, `this.config` and a plain
  plugin's `require('haraka-config')` from this package's `@haraka/config` 2, also when the install has its own
  `haraka-config` 1.x. A plain plugin that requires another v3 core library by its v3 name (`haraka-net-utils`,
  `haraka-utils`, …) and finds none of its own gets the 2.x `@haraka/*` module with v3's signatures (`v3Module`,
  `src/v3-modules.ts`): config `getDir(name, opts, cb)`, net-utils `get_mx`/`get_ips_by_host`/`get_public_ip` callbacks
  and an assignable `config`, message-stream `add_line_end(cb)`/`get_data(cb)`, utils `FsyncWriteStream.close(cb)`.
- Search order for a `config/plugins` name (v3's): `plugins/<name>.js`, the package `haraka-plugin-<name>`, a package
  directory `plugins/<name>/` (loaded by its `main`), the package `<name>`, then this package's `plugins/` (v3.4.2's
  bundled plugins, unmodified, without `auth/auth_vpopmaild`: plugins/README.md). Packages, and the bases `inherits()`
  names, resolve as Node does from the install root (its `node_modules`, those above it, `NODE_PATH`). A native plugin
  of the same name in `@haraka/plugin-bundled` or the server's built-ins takes precedence; an install's own file or
  package directory wins over both.
- Renamed v3 names (`renameV3Plugins`): old `config/plugins` entries load under their current plugin (`dnsbl` →
  `dns-list`, `rcpt_to.access` → `access`, ...); `dkim_sign` keeps its name as a native v4 plugin.
- v3 logger with `[conn_id]`/`[txn_id]` from the current scope (`[boot]` outside a session), in text, JSON and logfmt.

## Public API

- `HookRunner`, `LegacyResult` and the runner types.
- `legacyDefinition`, `bindCompat`, `legacyDecision`, `connectionContext`, `runPhase`.
- `Connection`, `createConnection`, `projectConfig`, `Transaction`, `createTransaction`.
- `Plugin`, `loadAndCompile`, `registry`, `newGlobals`, `bundledPluginsDir`.
- `logger`, `pluginConsole`, `LegacyAddress`, `detectShape`, `toShape`, `outbound`.
- `HMailItem`, `hmailFor`, `mxHosts`, `deferredParams`, `bounceParams`, `deliveredParams`.
- `renameV3Plugins`, `v3Renamed`.

## Configuration

None of its own. v3 plugins read their own files (`config/<plugin>.ini`, ...) through `this.config`, as in v3.

## Standards

Haraka v3.4.2 plugin API and hook semantics ([Plugins.md](https://github.com/haraka/Haraka/blob/v3.4.2/docs/Plugins.md)).

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/smtp`, `@haraka/queue`, `@haraka/email-address`, and the 2.x line of the v3
  libraries: `@haraka/config`, `@haraka/constants`, `@haraka/dsn`, `@haraka/email-message`, `@haraka/message-stream`,
  `@haraka/net-utils`, `@haraka/notes`, `@haraka/results`, `@haraka/tld`, `@haraka/utils`.
- Used by: `haraka` (v3 plugin loading, the v3 CLI), `testing` (the `haraka-test-fixtures` drop-in).

## Tests

```sh
node --test 'packages/kernel/legacy/test/**/*.test.ts'
```

`runner.diff.test.ts` runs differential scenarios against v3's own `plugins.js` (`test/v3/`); `parity.test.ts` loads
the bundled v3 plugins through `createServer`. The v3.4.2-vs-v4 run of npm plugins is `test/parity/npm-plugins.ts`. The runner is
on the 100% coverage list.

## Limits and gaps

- Not ported by design: `queue/smtp_bridge` (needs the client's password), vpopmaild's `sysadmin` CRAM-MD5,
  INTERNALCMD.
- Not built: LMTP to a unix socket (`lmtp.ini path=`), `haraka -t` and `-p`, `server.http.app` (express) for v3
  plugins, `hmail.path`, hooks registered after `register()` returns.
- v4 behaviour changes for v3 operators: [packages/kernel/haraka/v3-to-v4.md](../haraka/v3-to-v4.md).

Details: [docs/reference/v3-plugin-parity.md](../../../docs/reference/v3-plugin-parity.md).
