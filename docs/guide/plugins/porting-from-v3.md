# Porting a v3 plugin

v3 plugins run unchanged on v4: the legacy layer loads them from `plugins/` and `node_modules/`
([parity](../../reference/v3-plugin-parity.md)). This page is for moving one to the native API. Native and v3 plugins
mix in one `config/plugins`, and share notes and results.

[Writing a plugin](writing.md) builds `subject_filter` in both styles ([native](writing.md#the-native-plugin),
[v3-style](writing.md#the-same-plugin-v3-style)). The objects a handler touches are in the
[objects reference](../../reference/generated/objects.md), the hooks in the [hooks reference](../../reference/generated/hooks.md).

The logic of a hook ports almost line by line. What changes is how a hook answers, where its objects live, how it reads
config, and a few names that kept their spelling and changed meaning. The examples on this page are files that run in
`packages/kernel/haraka/test/docs/porting-from-v3`.

## Five silent traps

A port can type-check, run and still behave differently. Node strips types without checking them: run `npx tsc --noEmit`
on a ported plugin. It catches trap 3, and the `rcpt.address` and `this` traps below. It does not catch traps 1, 2, 4 and 5.

### 1. A throw is a 451

In v3 a hook that threw went on as if it had called `next()`. On v4 a throw, a rejected promise or a timeout answers
`451` (`421` at connect), for a v3 plugin on the legacy layer too ([v3 to v4](../../../packages/kernel/haraka/v3-to-v4.md#plugins)).
A port that crashes on a message that v3 let through now defers it.

```js
exports.hook_data_post = function (next, connection) {
  JSON.parse(connection.transaction.header.get('X-Tag'))
  next()
}
```

For an advisory plugin set `on_error: 'continue'`, or `on_error=continue` on its `config/plugins` line: the crash is
logged and the mail goes on. Otherwise catch what can fail.

```ts
export default definePlugin({
  name: 'trap_throw',
  on_error: 'continue',
  hooks: {
    data_post(ctx) {
      JSON.parse(ctx.headers.first('X-Tag') ?? '')
    },
  },
})
```

### 2. A decision that is not returned is lost

A v3 plugin that forgot `return` before `next(DENY, …)` still worked: the first `next` answered and the later ones were
ignored. A decision in v4 is a value. [`reject(…)`](../../reference/generated/objects.md#reject) without `return` does nothing, the hook ends with no decision, and the
mail is accepted (`250`).

```js
if (subject.includes('lottery')) next(DENY, 'No lottery')
next()
```

```ts
if (subject.includes('lottery')) return reject(550, '5.7.1', 'No lottery')
```

### 3. `headers.get` returns an array

v3 `header.get(name)` returns one string: every value joined by a newline, each with its trailing newline, and `''`
when the header is missing. `ctx.headers.get(name)` returns an array of the values. `first(name)` returns the first
value as a string, or `undefined`. `ctx.headers` is a [`HeaderEditor`](../../reference/generated/objects.md#headereditor), and
`ctx.headers.get('Subject').toLowerCase()` is a `TypeError`: a `451` for every message.

```js
const subject = connection.transaction.header.get('Subject').toLowerCase()
```

```ts
const subject = (ctx.headers.first('Subject') ?? '').toLowerCase()
```

### 4. `ctx.results` is per message

v3 `connection.results` lives as long as the connection and `connection.transaction.results` as long as the message.
`ctx.results` ([`PluginResults`](../../reference/generated/objects.md#pluginresults)) is the message's results from MAIL on, and the connection's
before it. A plugin that writes for a later message to read uses `ctx.session.results`
([`ResultStore`](../../reference/generated/objects.md#resultstore)), which takes the plugin name as its first argument.

```js
connection.results.add(this, { pass: 'known' })
```

```ts
ctx.session.results.add(ctx.plugin.name, { pass: 'known' })
```

### 5. A note name is not checked

`ctx.session.notes` ([`Notes`](../../reference/generated/objects.md#notes)) is `connection.notes`, and `ctx.txn.notes` is `transaction.notes`.
A value read by name is `unknown` and no name is checked: `notes.greted` reads `undefined` and nothing fails.
[`defineNote`](../../reference/generated/objects.md#definenote) makes the key a constant, read with `notes.get(greeted)` and written with
`notes.set(greeted, true)`. A v3 plugin still reads the value under the key's name.

```ts
if (ctx.session.notes.greted === true) return reject(550, '5.7.1', 'Already greeted')
```

```ts
const greeted = defineNote<boolean>('greeted', 'session')
```

More on notes: [Notes](writing.md#notes).

## Three more traps

- **`rcpt.address` is not a string.** A v3 `rcpt` handler got the address as a string. A native one gets a
  [`Recipient`](../../reference/generated/objects.md#recipient), whose `address` is an [`Address`](../../reference/generated/objects.md#address): `rcpt.address.address` is the string.
  A comparison with a string is false for every recipient: a type error in TypeScript, silent in JavaScript.

  ```ts
  if (rcpt.address.address === 'blocked@example.com') return reject(550, '5.7.1', 'Blocked')
  ```

- **There is no `this`.** A hook is a function of `ctx`. Keep what a plugin holds in a module-level variable, or set it in
  `setup(env)` ([`SetupEnv`](../../reference/generated/objects.md#setupenv)) when it needs config. Each worker process has its own, as `this` had.

  ```ts
  const recent = new Set<string>()
  ```

- **A hook answers once.** There is no second `next()`, and no `next(OK)` followed by more work. Do the work before the
  return. To work after the reply is written, use the `queue_ok` hook: its errors are only logged.

  ```ts
  queue_ok(ctx, receipt, reply) {
    answered.push(`${receipt.id} ${reply}`)
  },
  ```

## The objects

A handler gets `ctx` ([`TransactionContext`](../../reference/generated/objects.md#transactioncontext) after MAIL, otherwise
[`SessionContext`](../../reference/generated/objects.md#sessioncontext)). The v3 `connection` is `ctx.session`
([`Session`](../../reference/generated/objects.md#session)), `connection.transaction` is [`ctx.txn`](../../reference/generated/objects.md#transaction), and `transaction.header` is
[`ctx.headers`](../../reference/generated/objects.md#headereditor). In each hook the types say which of them can be `null`.

The most used members first. A row with an empty Note is the same on both sides.

| v3 | native | Note |
| -- | ------ | ---- |
| `connection.notes.greeted` | `ctx.session.notes.greeted` | |
| `transaction.notes.score` | `ctx.txn.notes.score` | JSON only: other values are dropped when the message is queued |
| `transaction.results.get('seed').pass` | `ctx.results.of('seed')?.pass` | `ctx.results.get()` is the plugin's own entry |
| `connection.results.get('seed').fail` | `ctx.session.results.get('seed')?.fail` | |
| `connection.remote.ip` | `ctx.session.remote.ip` | also `ctx.remote.ip` |
| `connection.remote.is_private` | `ctx.session.remote.isPrivate` | camelCase |
| `connection.remote.host` | `ctx.session.remote.host` | |
| `connection.relaying` | `ctx.session.relaying` | read only |
| `connection.relaying = true` | `ctx.session.setRelaying(true)` | assigning throws |
| `connection.notes.auth_user` | `ctx.session.auth?.username` | [`AuthIdentity`](../../reference/generated/objects.md#authidentity) or `null`; the note is still set for v3 plugins |
| `transaction.rcpt_to[0].address` | `ctx.txn.rcpts[0]?.address.address` | `rcpts` is read only |
| `transaction.rcpt_to[0].host` | `ctx.txn.rcpts[0]?.address.host` | |
| `transaction.rcpt_to[0].user` | `ctx.txn.rcpts[0]?.address.user` | |
| `transaction.mail_from.address` | `ctx.txn.mailFrom?.address` | `null` before MAIL |
| `transaction.header.get('X-A')` | `ctx.headers.first('X-A')` | see [Headers](#headers) |
| `transaction.header.get_all('X-A')` | `ctx.headers.get('X-A')` | an array without trailing newlines |
| `transaction.header.get_decoded('Subject')` | `ctx.headers.decoded('Subject')[0]` | |
| `transaction.add_header('X-End', '1')` | `ctx.headers.add('X-End', '1')` | appends |
| `transaction.add_leading_header('X-Top', '1')` | `ctx.headers.prepend('X-Top', '1')` | inserts at the top |
| `transaction.remove_header('X-Old')` | `ctx.headers.remove('X-Old')` | returns the count |
| `transaction.uuid` | `ctx.txn.id` | |
| `connection.uuid` | `ctx.session.id` | |
| `connection.tls.enabled` | `ctx.session.tls !== null` | |
| `connection.hello.host` | `ctx.session.hello?.host` | `null` before HELO |
| `connection.local.port` | `ctx.session.local.port` | |
| `transaction.data_bytes` | `ctx.txn.body?.size` | `null` before DATA |
| `connection.capabilities.push('X-CUSTOM')` | `return [...capabilities, 'X-CUSTOM']` | in the `capabilities` hook; a short list replaces the whole list |
| `connection.loginfo(this, 'checked')` | `ctx.log.info('checked', { listener: ctx.session.listener.name })` | a message and fields |

## Answering

A hook returns its decision. Nothing returned continues, as `next()` did. Native decisions have no default code: each
call names the reply code and the enhanced status. What the v3 verdicts sent, measured on the legacy layer:

| v3 | native | Reply |
| -- | ------ | ----- |
| `next(OK)` | `return accept()` | |
| `next(DENY, 'No')` | `return reject(550, '5.7.1', 'No')` | `550 5.7.1`; `554` at connect, `554 5.7.1` at DATA |
| `next(DENYSOFT, 'Later')` | `return tempfail(450, '4.7.1', 'Later')` | `450 4.7.1`; `421` at connect, `451 4.7.1` at DATA, `450 4.3.0` at the `queue` hook |
| `next(DENYDISCONNECT, 'Goodbye')` | `return reject(550, '5.7.1', 'Goodbye', { disconnect: true })` | the refusal, then the connection closes |
| `next(DENYSOFTDISCONNECT, 'Back later')` | `return tempfail(421, '4.7.1', 'Back later', { disconnect: true })` | `421 4.7.1` |

`next(OK, value)` in a hook that provides a value (`queue`, `lookup_rdns`, `get_mx`) is `return value`, and
`next(OK)` in `unrecognized_command` after `connection.respond` is `return reply(…)`. Each hook lists what it
accepts in the [hooks reference](../../reference/generated/hooks.md). The helpers are
[`accept`](../../reference/generated/objects.md#accept), [`reject`](../../reference/generated/objects.md#reject) and
[`tempfail`](../../reference/generated/objects.md#tempfail).

## Config

v3 loads config in `register` and keeps it on `this`, with a reload callback. A native plugin declares the file and
its schema, and `ctx.config` is always the current snapshot: it swaps between phases, so no callback is needed.

```js
this.cfg = this.config.get('config_pair.ini', { booleans: ['+main.enabled', '-main.strict'] }, () =>
  this.load_config(),
)
this.excludes = this.config.get('config_pair.excludes', 'list')
this.banner = this.config.get('config_pair.banner', 'value')
```

```ts
config: {
  file: 'config_pair.ini',
  schema: {
    main: { enabled: 'bool=true', strict: 'bool=false', max: 'int=3', words: 'list=' },
    routes: 'map<string>',
  },
  files: {
    excludes: { file: 'config_pair.excludes', format: 'list' },
    banner: { file: 'config_pair.banner', format: 'value' },
  },
},
```

Both read the same files and give the same values, except a list: `words = a, b` is the string `'a, b'` in v3 and
the array `['a', 'b']` in `ctx.config`.

- The `booleans` list goes: a boolean is `bool` in the schema, a number `int`, a list `list`.
- A flat file (`config.get(name, 'list')`, `'value'`, `'data'`) is an entry of `files`, read as `ctx.config.files.<name>`.
  A second file in json, yaml or ini is one too.
- A section whose keys are data (`[routes]`) is `map<string>`; one section per domain is `'*'`; bare keys are `keys`.
- Config that ships with the plugin goes in `defaults`.
- The reload callback goes. `env.onReload` runs code after a reload, for state derived from the config.

All of it, with `haraka config check` and library mode: [Config files](writing.md#config-files).

## Notes and results

Notes and results written by v3 plugins are what native plugins read, and the other way round, as in the table above.
Typed note keys and the dot paths of `notes.get('a.b')`: [Notes](writing.md#notes). `results.add`, `push`, `incr` and
`has` keep their v3 meaning, with the plugin argument dropped on [`ctx.results`](../../reference/generated/objects.md#pluginresults). The keys the built-in checks write for
v3 readers: [Plugin results](../../reference/plugin-results.md).

## Headers

- `ctx.headers.get(name)` returns an array; `first(name)` the first value; `decoded(name)` the decoded values. The
  values have no trailing newline. v3 kept it and joined values with a newline: `get('X-A')` was `'1\n\n2\n'` for two
  fields. `v3HeadersDecoded(ctx.headers)` gives the v3 decoded map.
- `add` appends, like `transaction.add_header`. `prepend` inserts at the top, like `transaction.add_leading_header`.
  The v3 method `transaction.header.add` also inserts at the top: it is `prepend`.
- `add`, `prepend` and `insert` throw on a name that is not a field name or a value with a line break: a `451`.
- `ctx.headers.fields()` lists the fields in order.

## The envelope

`rcpt_to` is read only. `rcpt_to.pop()` and `push()` become calls on the
[`EnvelopeEditor`](../../reference/generated/objects.md#envelopeeditor), which the change log records. Build the new address with
`buildAddress` or `parseAddress`, both exported by `haraka`.

```js
rcpt.user = rcpt.user.replace(/\+.*$/, '')
```

```ts
for (const [i, { address }] of ctx.txn.rcpts.entries()) {
  const user = (address.user ?? '').replace(/\+.*$/, '')
  if (user !== address.user) ctx.txn.envelope.replaceRecipient(i, buildAddress(user, address.host ?? ''))
}
```

## No native twin yet

- **`this.inherits('auth/auth_base')`.** A v3 plugin that inherits it runs unchanged. A native login plugin builds the
  parts itself: a `DirectoryBackend` (`name`, `capabilities`, `principal`, `lookup`, `resolveAddress`, `domain`,
  `verifyPassword`), an `Authenticator`, mechanisms (`plainMechanism`, `loginMechanism`, `cramMd5Mechanism`) and
  `env.provideService(saslServiceRef, createSaslService({ authenticator, mechanisms }))`, all exported by `haraka`.
  Nothing wraps a single `check_plain_passwd` function yet. The native
  [`auth/flat_file`](../../../packages/kernel/haraka/src/plugin-bundled/flat-file.ts) is the model to copy.
- **`server.notes` as a shared bus.** No native hook gets `server`. A value one plugin keeps is a module-level
  variable. A value other plugins use is a service: one plugin provides it with `env.provideService(ref, value)`,
  the others read it with `ctx.services.get(ref)`. `createServiceRef` makes the ref.

  ```js
  server.notes.count = 0
  ```

  ```ts
  const counterRef = createServiceRef<{ next(): number }>('porting.counter')
  ```

  ```ts
  env.provideService(counterRef, { next: () => ++count })
  ```

  ```ts
  ctx.services.get(counterRef).next()
  ```

- **`message_stream.pipe`.** The body is a web stream. `Readable.fromWeb` gives a Node stream for `pipe` and `pipeline`.
  `line_endings: '\n'` is `lineEndings: 'lf'`, `skip_headers` is `skipHeaders`.

  ```js
  connection.transaction.message_stream.pipe(sink, { line_endings: '\n', skip_headers: true })
  ```

  ```ts
  await pipeline(Readable.fromWeb(ctx.txn.body.stream({ lineEndings: 'lf', skipHeaders: true })), sink)
  ```

- **Redis.** `inherits('haraka-plugin-redis')` and `server.notes.redis` are `redisServiceRef`: [Redis](writing.md#redis).
- **Outbound hooks.** The `hmail` object is `ctx.delivery`
  ([`DeliveryAttempt`](../../reference/generated/objects.md#deliveryattempt): `item`, `attempt`, `startedAt`). The hook
  types (`OutboundHooks`, `DeliveryCtx`, `MxHost`) are exported by `haraka`. `outbound.send_email` has no one-call twin:
  a plugin enqueues an `EnqueueRequest` through `queueStoreRef`.
- **No twin at all:** `connection.rcpt_count` and `msg_count`, `results.get_all()`, the `log` hook, and
  `server.http.app` with `init_http` and `init_wss` (a route is an admin route: [Extending the API](extending-the-api.md)).
