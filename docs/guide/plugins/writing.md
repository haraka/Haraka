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
  works too.
- A hook returns nothing to let the message go on, or a decision: `reject(550, '5.7.1', 'text')`, `tempfail()`,
  `discard()`, all exported by `haraka`. A throw or a timeout becomes a `451`, so the sender retries.
- `ctx.results.add` records what the plugin found, for the logs and later plugins.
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

## Notes

Notes carry a value from one plugin to the next. `ctx.session.notes` lives as long as the connection,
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

## A service plugin: video calls for bookings

A plugin can also provide a service other parts of the server ask for by a typed ref. Video calls for booking pages
are one: the engine asks the `video.provider` service for a room per booking, and for the URL to join it with. The
contract is in `haraka/core`:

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
import { definePlugin } from "haraka";
import { joinPaths, videoProviderRef } from "haraka/core";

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
