# Writing a plugin

Build a Haraka v4 plugin with a config file and tests, first as a native TypeScript plugin, then as a v3-style one.

The example, `subject_filter`, looks at the Subject of each message after DATA. When it contains a listed word, the
recipients who asked for strict filtering do not get the message; everyone else still does.

## Set up a project

Node 24.22 or later. Work in a directory with `haraka` installed, so the plugin and its tests can import it:

```sh
mkdir mail-plugins && cd mail-plugins
npm init -y
npm pkg set type=module
npm i haraka
npx haraka -p subject_filter
```

`haraka -p` writes `plugins/subject_filter.ts`, `test/subject_filter.test.ts` and a README for the plugin.
`--check` writes a `defineCheck` plugin instead, `--legacy` a v3-style one. Node runs the `.ts` files directly, with no
build step.

## The native plugin

Replace `plugins/subject_filter.ts`:

```ts
import { definePlugin } from "haraka";

export default definePlugin({
  name: "subject_filter",
  config: {
    file: "subject_filter.ini",
    schema: {
      main: {
        words: "list=",
        strict: "list<email>=",
      },
    },
  },
  hooks: {
    data_post(ctx) {
      const subject = (ctx.headers.decoded("Subject")[0] ?? "").toLowerCase();
      const word = ctx.config.main.words.find((w) =>
        subject.includes(w.toLowerCase()),
      );
      if (word === undefined) return;
      ctx.results.add({ fail: word });
      const strict = new Set(
        ctx.config.main.strict.map((a) => a.toLowerCase()),
      );
      for (let i = ctx.txn.rcpts.length - 1; i >= 0; i--) {
        if (strict.has(ctx.txn.rcpts[i]?.address.address.toLowerCase() ?? ""))
          ctx.txn.envelope.removeRecipient(i);
      }
    },
  },
});
```

- `config` names the file and its schema. The server checks the file against the schema, so `ctx.config.main.words`
  is a string array. An invalid file stops the start; an invalid edit later keeps the last good config. Each key can
  also come from
  the environment (`HARAKA_SUBJECT_FILTER__MAIN__WORDS`). The schema language is in the
  [@haraka/config README](https://github.com/haraka/haraka-config#schema-api); any Standard Schema (zod, valibot)
  works too. More files and shipped defaults: [Config files](#config-files).
- A hook returns nothing to let the message go on, or a decision: [`reject(550, '5.7.1', 'text')`](../../reference/generated/objects.md#reject), [`tempfail()`](../../reference/generated/objects.md#tempfail),
  [`discard()`](../../reference/generated/objects.md#discard), all exported by `haraka`. A throw or a timeout becomes a `451`, so the sender retries.
- [`ctx.results.add`](../../reference/generated/objects.md#pluginresults) records what the plugin found, for the logs and later plugins.
- `envelope.removeRecipient(i)` takes one recipient out of the delivery and leaves the others; the change log records
  it.

To rewrite the envelope (`setMailFrom`, `addRecipient`, `replaceRecipient`), build the new address with
`parseAddress('user@example.com')` or `buildAddress(localPart, domain)`, both exported by `haraka`. They check it as the
session checks MAIL FROM and RCPT TO, and throw on an invalid one; `''` and `<>` are the null sender. Like
smtp.ini `[main] postel`, they take a local part longer than 64 octets (SRS, VERP) unless `{ postel: false }` is
passed. A local part that is not a dot-atom is passed quoted: `buildAddress('"a b"', 'example.com')`.

`v3HeadersDecoded(ctx.headers)` returns Haraka 3's `transaction.header.headers_decoded` map, for a plugin that passes
it on: values keep their trailing whitespace and get decoded RFC 2231 parameters appended, which `headers.decoded()`
does not do.

Every SMTP hook, its arguments and the decisions it takes: [the hook map](../../../packages/kernel/haraka/src/smtp/hooks.ts).

Text a plugin writes for a person (a mail body, a page) goes through a message catalog: [Localizing a plugin](localizing.md).

`config/subject_filter.ini`:

```ini
[main]
words = lottery, prize
strict = ann@example.com
```

## What to import

Import from `haraka` and nothing else:

```ts
import { definePlugin, reject, tempfail, type OutboundHooks } from "haraka";
```

The root has what a plugin uses: the definitions, decisions, contexts, notes and config schemas, the hook types
(inbound and outbound), service refs, the SASL pieces of a login plugin, the localizing helpers and `publicFetch`.

Every other subpath of the package (`haraka/core`, `haraka/queue`, `haraka/redis`, …) is internal. haraka-suite and
the add-ons use them, and they may change in any release. [The list](../../../packages/kernel/haraka/README.md#internal-subpaths)
is in the package README. `haraka/redis` is a raw client: a plugin that imports it must pin the `haraka` version.
A plugin that needs Redis imports `redisServiceRef` from `haraka` instead: see [Redis](#redis).

## Notes

Notes carry a value from one plugin to the next. [`ctx.session.notes`](../../reference/generated/objects.md#notes) lives as long as the connection,
`ctx.txn.notes` as long as the transaction, and a v3 plugin sees the same values as `connection.notes` and
`transaction.notes`. A typed key is the recommended way:

```ts
import { defineNote } from "haraka";

const score = defineNote<number>("score", "session", () => 0);

ctx.session.notes.set(score, ctx.session.notes.ensure(score) + 1);
const now = ctx.session.notes.get(score); // number | undefined
```

A key is `"session"` or `"transaction"` scoped, and using it on the other scope throws. A name works too, as in v3,
and shares the store with the typed keys. Read by name, a note is `unknown`:

```ts
ctx.session.notes.seen_greeting = true;
const seen = ctx.session.notes.seen_greeting === true;
delete ctx.session.notes.seen_greeting;
```

`notes.get("a.b")` and `notes.set("a.b", value)` take a dot path, create the objects on the way and read `undefined`
from a missing one, as `haraka-notes` does. `get`, `set`, `ensure`, `delete` and `legacy` are the API: assigning or
deleting one of them as a note name throws (v3 notes cannot hold them either). A transaction note that is not JSON
(a `Map`, a function, a cycle) is dropped when the message is queued; typed keys only allow JSON values.

## Test it

Replace `test/subject_filter.test.ts`. The test runs the real SMTP server in-process, with the config as objects
(named by file without the extension), and a second plugin that takes each message in place of the queue:

```ts
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createServer, definePlugin, type Server } from "haraka";
import subjectFilter from "../plugins/subject_filter.ts";

/** Takes every message instead of the queue and records who it would reach. */
const reached: string[][] = [];
const capture = definePlugin({
  name: "capture",
  hooks: {
    queue(ctx) {
      reached.push(ctx.txn.rcpts.map((r) => r.address.address));
      return { id: "test" };
    },
  },
});

describe("subject_filter", () => {
  let server: Server;
  before(async () => {
    server = await createServer({
      config: {
        smtp: {
          main: { host_list: ["example.com"] },
          "listener:mx": { host: "127.0.0.1", port: 0, tls: "none" },
        },
        http: { main: { enabled: false } },
        log: { main: { level: "emerg" } },
        subject_filter: {
          main: { words: "lottery,prize", strict: "ann@example.com" },
        },
        plugins: ["subject_filter", "capture"],
      },
      plugins: [subjectFilter, capture],
    });
  });
  after(() => server.close());

  async function send(subject: string): Promise<string> {
    const conn = server.inject("mx");
    let reply = Buffer.from(await conn.read()).toString();
    const lines = [
      "EHLO client.test",
      "MAIL FROM:<x@sender.test>",
      "RCPT TO:<ann@example.com>",
      "RCPT TO:<bob@example.com>",
      "DATA",
    ];
    for (const line of [...lines, `Subject: ${subject}\r\n\r\nHello\r\n.`]) {
      conn.write(`${line}\r\n`);
      reply = Buffer.from(await conn.read()).toString();
    }
    await conn.end();
    return reply;
  }

  it("delivers a clean message to everyone", async () => {
    reached.length = 0;
    assert.match(await send("Minutes"), /^250 /);
    assert.deepEqual(reached, [["ann@example.com", "bob@example.com"]]);
  });

  it("drops a matching message for strict recipients only", async () => {
    reached.length = 0;
    assert.match(await send("You won the LOTTERY"), /^250 /);
    assert.deepEqual(reached, [["bob@example.com"]]);
  });
});
```

```sh
node --test
```

To try a message file against the plugin and the config in `config/`:

```sh
npx haraka -t subject_filter --message msg.eml --envrcpt ann@example.com,bob@example.com
```

It prints each SMTP reply, the hooks that ran and the results (`txn.subject_filter: {"fail":["lottery"]}`).
`@haraka/testing` has `createTestKernel` for hook-level tests without a server:
[its README](../../../packages/kernel/testing/README.md).

## Install it

Copy `plugins/subject_filter.ts` into the server's `plugins/` directory and `config/subject_filter.ini` into its
`config/`, add `subject_filter` to `config/plugins` and restart. A plugin there imports `haraka` from the running
server, also with a global install. A plugin published to npm as `haraka-plugin-<name>` ships compiled JavaScript:
Node does not strip types under `node_modules`.

## Config files

A plugin's `config` names its main file. It can also read other files, and ship default config of its own. The example,
`dnsbl_lite`, refuses clients whose address starts with a listed prefix (`dnsbl_lite.zones`), says why from a table
(`[routes]`), rewrites aliases (`dnsbl_lite.aliases.json`) and limits recipients per domain (one section per domain).

`plugins/dnsbl_lite/index.ts`:

```ts
import { definePlugin, parseAddress, reject, tempfail } from 'haraka'

export default definePlugin({
  name: 'dnsbl_lite',
  config: {
    file: 'dnsbl_lite.ini',
    schema: {
      main: { text: 'string=Listed', max: 'int=3' },
      routes: 'map<string>',
      '*': { max: 'int=3' },
    },
    files: {
      zones: { file: 'dnsbl_lite.zones', format: 'list' },
      aliases: { file: 'dnsbl_lite.aliases.json', format: 'json', schema: { aliases: 'map<email>' } },
    },
    defaults: new URL('./config/', import.meta.url),
  },
  hooks: {
    connect(ctx) {
      const { zones } = ctx.config.files
      const zone = zones.find((prefix) => ctx.session.remote.ip.startsWith(prefix))
      if (zone === undefined) return
      return reject(554, '5.7.1', ctx.config.routes[zone] ?? ctx.config.main.text)
    },
    rcpt(ctx, rcpt) {
      const { aliases } = ctx.config.files.aliases
      const target = aliases[rcpt.address.address]
      if (target !== undefined) ctx.txn.envelope.replaceRecipient(ctx.txn.rcpts.length - 1, parseAddress(target))
      const max = ctx.config[rcpt.address.host ?? '']?.max ?? ctx.config.main.max
      if (ctx.txn.rcpts.length > max) return tempfail(452, '4.5.3', 'Too many recipients')
    },
  },
})
```

- `file` and `schema` are the main file, as above. `ctx.config` is its snapshot, with `ctx.config.files.<name>` for
  each entry of `files`.
- `files` names the other files. `format` says how one is read, and sets the type of `ctx.config.files.<name>`:

  | `format` | Type | Read as |
  | -------- | ---- | ------- |
  | `list` | `readonly string[]` | lines trimmed; blank lines and `#` comments skipped |
  | `value` | `string \| null` | the first line that is not a comment |
  | `data` | `readonly string[]` | every line as written |
  | `json`, `yaml`, `hjson`, `ini` | `unknown`; with a `schema`, its output type | parsed; the `schema` takes the same kinds as the main file's |

- `defaults` is the plugin's own config directory, a path or a `file:` URL. The server reads each of the plugin's files
  from it first and puts the operator's file over it. Ini, json and yaml merge key by key, so `[routes]` has the shipped
  entries and the operator's. A `list`, `value` or `data` file does not merge: the operator's file replaces the shipped one.
  The plugin ships the directory with its code.
- `routes: 'map<string>'` is a section whose keys are data. `'*'` is the shape of every other section, one per domain
  here, and the sections come back under their own names. `keys` is a section of bare keys. The
  [@haraka/config README](https://github.com/haraka/haraka-config#schema-api) has all three.
- `files` is a reserved section name: `definePlugin` throws when the main schema has one and the plugin declares `files`.
- Environment variables set none of these: not the extra files, and not `map`, `keys` or `'*'` entries.

The shipped defaults, `plugins/dnsbl_lite/config/dnsbl_lite.ini`:

```ini
[main]
text = Listed by the shipped defaults

[routes]
198.51.100. = Documentation range, shipped
```

`plugins/dnsbl_lite/config/dnsbl_lite.zones`:

```list
198.51.100.
```

`plugins/dnsbl_lite/config/dnsbl_lite.aliases.json`:

```json
{
  "aliases": {
    "postmaster@example.com": "ann@example.com"
  }
}
```

The operator's `config/dnsbl_lite.ini`:

```ini
[main]
max = 2

[routes]
203.0.113. = Listed by the operator

[example.com]
max = 1
```

`config/dnsbl_lite.zones`:

```list
# one client address prefix per line
203.0.113.
192.0.2.
```

The plugin then refuses `203.0.113.x` with `Listed by the operator` (the operator's route), `192.0.2.x` with `Listed by the
shipped defaults` (`main.text` comes from the defaults, `max` from the operator) and lets `198.51.100.x` in: the
operator's zones file replaced the shipped list. `postmaster@example.com` goes to `ann@example.com`, from the shipped
`dnsbl_lite.aliases.json`.

### Missing, invalid and changed files

- A missing extra file is the empty value of its format: `[]` for `list` and `data`, `null` for `value`, `{}` for the
  rest (a `schema` sees that `{}`). With `required: true` the start fails and names the plugin and the file. A missing
  main file is the schema's defaults, as before.
- A file that is there and invalid fails the start, naming the plugin, the file and the key:
  `plugin dnsbl_lite: dnsbl_lite.aliases.json: aliases.sales: expected an email address`.
- A plugin has one snapshot of all its files. A good edit of any file swaps the whole snapshot and runs `env.onReload`
  once. An invalid edit of any file keeps the last good snapshot of all of them, and the log names the file and the key.
  The server watches every file of the plugin. It reads the `defaults` directory again on a reload but does not watch
  it: a change there takes a restart.

### Library mode

With `createServer({ config })` the config is objects. The main file is named without its extension, as before; an
extra file is named by its full file name, and its value is an array for `list` and `data`, a string for `value`, and an
object for the other formats. The `defaults` directory is not read: the objects are the whole config.

`library.ts`:

```ts
import type { createServer } from 'haraka'

type Config = Parameters<typeof createServer>[0]['config']

export const libraryConfig: Config = {
  smtp: { main: { host_list: 'example.com' }, 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' } },
  http: { main: { enabled: false } },
  log: { main: { level: 'emerg' } },
  me: 'mx.test',
  plugins: ['dnsbl_lite', 'capture'],
  dnsbl_lite: { main: { max: 5 }, routes: { '203.0.113.': 'Listed here' } },
  'dnsbl_lite.zones': ['203.0.113.', '198.51.100.'],
  'dnsbl_lite.aliases.json': { aliases: { 'sales@example.com': 'bob@example.com' } },
}
```

### Checking the files

`haraka config check` validates every extra file of every configured native plugin as it does the main file, and
names the plugin and the file in an error. A key or section that no schema entry, `map`, `keys` or `'*'` claims is a
warning, not an error, because v3 ignored it and so does the server. `dnsbl_lite.ini` with `tex = x` under `[main]` and
`maxx = 4` under `[example.com]`:

```text
config OK (/etc/haraka/config)
warning: dnsbl_lite.ini line 2: [main] tex: unknown key (plugin dnsbl_lite); did you mean text?
warning: dnsbl_lite.ini line 7: [example.com] maxx: unknown key (plugin dnsbl_lite); did you mean max?
listeners: mx 127.0.0.1:0
```

Only ini keys are checked this way; the values of a json or yaml file are checked, and the check says that its keys are not.

## Redis

A plugin that keeps state across connections and workers, such as a counter or a list of known senders, asks for the
Redis service. The server provides it, so a plugin imports `redisServiceRef` from `haraka` and gets the client from
`env.services` or [`ctx.services`](../../reference/generated/objects.md#services). Valkey works as well.

The plugin `conn_count` refuses the connections of an address past `max` in `window` seconds. `plugins/conn_count.ts`:

```ts
import { definePlugin, redisServiceRef, tempfail } from 'haraka'

export default definePlugin({
  name: 'conn_count',
  config: {
    file: 'conn_count.ini',
    schema: { main: { max: 'int=3', window: 'int=60' } },
  },
  hooks: {
    async connect(ctx) {
      const redis = ctx.services.get(redisServiceRef)
      const key = `conn_count:${ctx.session.remote.ip}`
      const [count] = await redis.multi().incr(key).expire(key, ctx.config.main.window).exec()
      if (count > ctx.config.main.max) return tempfail(421, '4.7.0', 'Too many connections from your address')
    },
  },
})
```

`conn_count.ini`:

```ini
[main]
max = 3
window = 60
```

`multi()` sends the two commands as one transaction. Each new connection restarts the expiry, so an address that keeps
connecting stays counted.

### Where the server is

The server reads `redis.ini`, the file of the v3 `haraka-plugin-redis`, so a v3 install keeps its file. `config/redis.ini`:

```ini
[server]
host = 127.0.0.1
port = 6379
db = 2

[opts]
password = secret
```

- `[server]` keys: `host` (`127.0.0.1`), `port` (`6379`), `db` (v3's `database` is read too; default 0), `username`,
  `password`.
- `[opts]` takes `username`, `password`, `db` and `database`, as v3 does. A key in `[server]` wins.
- `[pubsub]` and the node-redis socket options (`path`, `tls`, …) are not read. The connection is plain TCP, to one
  server: no TLS, Cluster or Sentinel.
- A change to the file applies without a restart. A new host, port or login makes the next command connect to it.

### What the client does

- The server connects when the first plugin runs a command. A server whose plugins never ask for Redis opens no
  connection.
- Each worker process has its own connection.
- Replies come as strings. A value goes in as the text it is given, so a number is stored as its digits and nothing is
  turned to or from JSON.
- If the connection drops, the client reconnects with a growing delay (100 ms to 5 s). Commands fail at once while it
  waits. A command in flight when the connection drops fails too, and Redis may have run it.
- A command rejects with a `HarakaError`. `REDIS_COMMAND` means Redis refused it (a wrong type, a syntax error).
  `REDIS_UNAVAILABLE` means there is no answer (`temporary` is true) and names the host and port. A hook that throws
  gets the usual [451](#the-native-plugin), or 421 from `connect`.
- The server closes the connection at shutdown, after the commands in flight.

### Commands

Typed methods, each with `string` keys; the value of `set` and `hset` may be a string or a number:

| Method | Redis | Reply |
| ------ | ----- | ----- |
| `get(key)` | GET | `string \| null` |
| `set(key, value, ttlSeconds?)` | SET [EX] | |
| `del(...keys)` | DEL | count deleted |
| `incr(key, by = 1)` | INCRBY | the new `number`; no expiry is set |
| `expire(key, seconds)` | EXPIRE | `boolean` |
| `ttl(key)` | TTL | seconds; -1 no expiry, -2 no key |
| `mget(...keys)` | MGET | `(string \| null)[]` |
| `hget(key, field)` | HGET | `string \| null` |
| `hset(key, { field: value })` | HSET | count of new fields |
| `hgetall(key)` | HGETALL | `Record<string, string>`, `{}` if no key |
| `hincrby(key, field, by = 1)` | HINCRBY | the new `number` |
| `hdel(key, ...fields)` | HDEL | count deleted |

`command(['ZADD', key, 1, 'member'])` runs any other command and returns its raw reply. `multi()` queues the same
methods and `command`, and `exec()` returns the replies in order, each typed like the method. A command that fails
rejects `exec()`, and the others have run: Redis does not roll back.

A plugin that needs pub/sub or a Redis feature past this client keeps using its own library.

## A service plugin: video calls for bookings

A plugin can also provide a service other parts of the server ask for by a typed ref. Video calls for booking pages
are one: the engine asks the `video.provider` service for a room per booking, and for the URL to join it with. The
contract is in `haraka`:

```ts
export interface VideoBooking {
  readonly id: string        // the booking's stable id: its token's random part
  readonly slug: string      // the page's address, or `ev` for an event's meeting: the join paths are /book/<slug>/…
  readonly token: string     // the visitor's signed token
  readonly title: string
  readonly start: number     // epoch ms
  readonly end: number
  readonly timeZone: string
}
export type VideoRole = "host" | "guest";
export interface VideoMeeting {
  readonly hostPath: string;   // /book/<slug>/h/<token>
  readonly guestPath: string;  // /book/<slug>/j/<token>
}
export interface VideoProvider {
  readonly id: string;
  meeting(booking: VideoBooking, signal?: Cancellable): Promise<VideoMeeting>;
  join(booking: VideoBooking, role: VideoRole, signal?: Cancellable): Promise<string>;
}
export const videoProviderRef = createServiceRef<VideoProvider>("video.provider");
```

`meeting` returns the two paths of the booking — core serves both, checks the token and the time window, and only
then calls `join`, so the provider never sees a session and its room URL stays out of the invitation. Throw
`new VideoProviderError("unavailable", "…")` when there is no room just now: the booking goes on without a call.
Return the paths as above; any other path is refused, because the invitation carries it. A calendar event's video call
is asked for the same way, with the page address `ev` and the event's title, times and zone.

A provider that needs no room service (Jitsi's rooms are named, not made) is a few lines:

```ts
import { definePlugin, joinPaths, videoProviderRef } from "haraka";

export default definePlugin({
  name: "jitsi",
  setup(env) {
    env.provideService(videoProviderRef, {
      id: "jitsi",
      meeting: async (b) => joinPaths(b.slug, b.token),
      join: async (b, role) =>
        `https://meet.example/${role === "host" ? "moderated/" : ""}${b.id}`,
    });
  },
});
```

One provider per server: a second `provideService(videoProviderRef, …)` fails the start with
`service video.provider is provided by jitsi and zoom`. Add the plugin to `config/plugins` and restart.

## Extension points

A plugin that lists `extends: ['haraka']` can add to what the server itself offers. `env.extensionPoint(point)` returns
the API of a point the server publishes; the plugin's `setup` runs before the server's services start.

| Point (`import` from `haraka`) | Adds |
| ------------------------------ | ---- |
| `adminRoutesExtensionPoint`    | routes on the admin API: [Extending the API](extending-the-api.md) |
| `backupContributorsExtensionPoint` | the backup of a store the plugin keeps |
| `certStoresExtensionPoint`     | a source of TLS certificates |

haraka-suite adds `storeDriversExtensionPoint` (from `haraka-suite/store`): store drivers by name.

## Backing up what a plugin stores

`haraka backup` knows the stores that ship with Haraka. A plugin that keeps data of its own, in a database server or in
files, adds a contributor, and the backup then covers it: the destination, the dated sets, retention, the schedule, the
failure alert and the pause of the blob garbage collection stay the command's.

```ts
import { definePlugin, backupContributorsExtensionPoint } from "haraka";

export default definePlugin({
  name: "my-store-backup",
  extends: ["haraka"],
  setup(env) {
    env.extensionPoint(backupContributorsExtensionPoint).add({
      name: "my-store",
      version: 1,
      phase: "database",
      covers: ["store.driver:my-store"],
      targets: async () => [],
      async backup(ctx, sink) {
        const dump = path.join(sink.scratch, "my-store.dump");
        await dumpMyStore(dump); // consistent as of one moment
        await sink.file("my-store.dump", dump);
        sink.note("rows", await countRows());
      },
      async restore(ctx, source) {
        await source.readFile("my-store.dump", path.join(ctx.root, "restore", "my-store.dump"));
        await loadMyStore(path.join(ctx.root, "restore", "my-store.dump"));
      },
      async verify() {
        return (await checkMyStore()) ? [] : ["my-store is damaged"];
      },
    });
  },
});
```

- `phase` orders the run: `database` contributors first, then `blob`, then `file`; within a phase, in the order they
  registered (`fallback: true` runs last, for a contributor that takes what the others left). The garbage collection
  is held off from before the first `database` contributor to the end of the last `blob` one, so a blob store copied in
  its phase holds every blob the database copies name. A store that is no database and no blob store uses `file`.
- `covers` lists the drivers it backs up as `<kind>:<name>`: `store.driver`, `store.blob`, `directory`, `queue`,
  `lists`, `suppression` and `bulk-inject`. When the config selects a driver no contributor covers, the backup fails
  before copying anything, unless `[backup] skip` names it.
- `sink.file(name, source)` copies a local file into the set; stage a dump in `sink.scratch` first. `sink.shared(area,
  name, source)` copies a write-once file into an area every set shares, once: a name already there with the same size
  is skipped. `sink.note` records details in the manifest and `source.notes` reads them back. `toName` and `fromName`
  turn a path into a name relative to `ctx.root` and back.
- `targets` lists the absolute paths a restore writes into. A restore refuses when one is not empty.
- `restore` runs only for contributors named in the set's manifest, in the same phase order, and fails when one is not
  installed or is older than the set (`version`). `ctx.config` is empty during a restore: use the names and notes.
- `verify` returns the problems it finds in what `restore` wrote.

A throw in `backup` fails the run and leaves the set incomplete: `latest.txt` still names the previous one.

`haraka backup` and `haraka restore` run no server: they load the plugins of `config/plugins` that extend `haraka` and
run their `setup`, with the extension points of a server published and nothing else started. A restore reads
`config/plugins` and the plugin settings from the set, so a new machine needs the plugin installed (in `plugins/` or
`node_modules`) and no config. A plugin that cannot be found or whose `setup` throws is skipped with one warning. A backup then fails for
a driver it was to cover (`X has no backup contributor`). A restore fails only when the set's manifest names a contributor that
no loaded plugin registered, and the message names the plugins that were skipped; a plugin that has no contributor
cannot stop a restore.

## The same plugin, v3-style

v3 plugins run unchanged on v4. This is `subject_filter` in the v3 API, as `plugins/subject_filter.js` (remove the
`.ts`: it wins over the `.js`):

```js
exports.register = function () {
  this.load_subject_filter_ini();
  this.register_hook("data_post", "check_subject");
};

exports.load_subject_filter_ini = function () {
  this.cfg = this.config.get("subject_filter.ini", () =>
    this.load_subject_filter_ini(),
  );
};

const list = (value) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

exports.check_subject = function (next, connection) {
  const txn = connection.transaction;
  const subject = (txn.header.get_decoded("Subject") ?? "").toLowerCase();
  const word = list(this.cfg.main.words).find((w) => subject.includes(w));
  if (!word) return next();
  txn.results.add(this, { fail: word });
  const strict = list(this.cfg.main.strict);
  txn.rcpt_to = txn.rcpt_to.filter(
    (rcpt) => !strict.includes(rcpt.address.toLowerCase()),
  );
  next();
};
```

The same test passes once it stops importing the plugin and passes only `capture` by value: the server finds
`subject_filter` in `plugins/` by name, as it does in production.

- `this.config.get` reads the same file, without a schema: every value is a string, so the plugin splits the lists
  itself, and a boolean must be declared (`{ booleans: ['+main.enabled'] }`).
- `rcpt.address` is a string, as in Haraka 3.x. A plugin whose source calls the older `address()` method gets
  addresses of that shape as hook arguments.
- A v3 plugin's own test suite runs on v4's drop-in `@haraka/test-fixtures`
  ([testing README](../../../packages/kernel/testing/README.md)).

What changes for v3 plugins on v4, such as a crash becoming a `451`: [v3-to-v4.md](../../../packages/kernel/haraka/v3-to-v4.md#plugins).
To move one to the native API: [Porting a v3 plugin](porting-from-v3.md).
