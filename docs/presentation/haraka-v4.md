---
marp: true
theme: default
paginate: true
size: 16:9
title: Haraka v4
description: The Haraka mail server, rebuilt
style: |
  :root {
    --ink: #1d2433;
    --muted: #5b6577;
    --accent: #d9480f;
    --accent-soft: #fff1e8;
    --panel: #f5f7fa;
  }
  section {
    font-family: "Inter", "Helvetica Neue", Arial, sans-serif;
    color: var(--ink);
    background: #ffffff;
    padding: 56px 72px;
    font-size: 26px;
    line-height: 1.4;
  }
  h1 { color: var(--ink); font-size: 1.9em; letter-spacing: -0.02em; margin-bottom: 0.3em; }
  h2 { color: var(--accent); font-size: 1.35em; letter-spacing: -0.01em; margin-bottom: 0.5em; }
  h3 { color: var(--ink); font-size: 1.0em; margin: 0 0 0.3em; }
  strong { color: var(--ink); }
  a { color: var(--accent); }
  code { background: var(--panel); color: var(--ink); border-radius: 4px; padding: 0.05em 0.3em; font-size: 0.85em; }
  pre { background: var(--panel); border-left: 4px solid var(--accent); border-radius: 8px; font-size: 0.62em; }
  pre code { background: transparent; color: var(--ink); }
  table { font-size: 0.68em; border-collapse: collapse; margin: 0 auto; }
  th { background: var(--ink); color: #fff; font-weight: 600; }
  th, td { padding: 6px 12px; border: none; }
  tr:nth-child(even) td { background: var(--panel); }
  ul { margin-top: 0.2em; }
  li { margin: 0.15em 0; }
  li::marker { color: var(--accent); }
  section::after { color: var(--muted); font-size: 0.55em; }
  footer { color: var(--muted); font-size: 0.5em; }
  .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 36px; }
  .cols3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 24px; }
  .card { background: var(--panel); border-radius: 12px; padding: 18px 22px; font-size: 0.8em; }
  .card h3 { color: var(--accent); }
  .card ul { padding-left: 1.1em; margin: 0; }
  .card * + h3 { margin-top: 0.8em; }
  .tag { display: inline-block; background: var(--accent-soft); color: var(--accent); border-radius: 999px;
         padding: 2px 14px; font-size: 0.6em; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; }
  .big { font-size: 2.6em; font-weight: 800; color: var(--accent); line-height: 1; }
  .muted { color: var(--muted); font-size: 0.75em; }
  .shot img { border: 1px solid #d5dae3; border-radius: 8px; box-shadow: 0 6px 18px rgba(29, 36, 51, 0.12); }
  .shot p { margin: 0; }
  .cols.wide { grid-template-columns: 2fr 3fr; }
  section.lead { background: linear-gradient(135deg, #1d2433 0%, #2b3550 60%, #d9480f 160%); color: #fff; justify-content: center; }
  section.lead h1 { color: #fff; font-size: 2.6em; }
  section.lead h2 { color: #ffd8c2; }
  section.lead strong, section.lead p { color: #fff; }
  section.lead::after { color: #c9cfdb; }
  section.divider { background: var(--ink); color: #fff; justify-content: center; }
  section.divider h1 { color: #fff; font-size: 2.4em; }
  section.divider p { color: #c9cfdb; }
  section.divider::after { color: #8b93a5; }
footer: Haraka v4 · MIT licensed
---

<!-- _class: lead -->
<!-- _paginate: false -->
<!-- _footer: '' -->

<span class="tag">Haraka v4</span>

# The Haraka mail server, rebuilt

## A fast, pluggable MTA — and, if you want it, a complete mail suite

**TypeScript · Node 24 · promises all the way down · MIT**

---

## What Haraka is

<div class="cols">
<div>

Haraka has been a fast, extensible **SMTP server in Node.js** for over a decade.

- An MTA that does what you program it to do
- A large plugin ecosystem on npm: `haraka-plugin-*`
- Filtering, routing, relaying and queueing at scale
- Simple to extend in JavaScript

</div>
<div class="card">

### Haraka v4 keeps that, and adds

- A modern core in TypeScript, built on promises
- Your v3 plugins and config, unchanged
- A new, typed plugin and config system
- Optional mailbox suite: IMAP, JMAP, CalDAV/CardDAV, Sieve, webmail, admin
- Bulk sending controls on par with dedicated bulk MTAs

</div>
</div>

---

## Two packages, one codebase

<div class="cols">
<div class="card">

### `npm i haraka`

**The mail server.** What Haraka users run today.

- SMTP in and out, queue, DSNs
- The v3 plugin API and the built-in v3 plugins
- Native SPF, DKIM, DMARC, ARC (opt-in)
- Shaping, IP pools, SQLite and Postgres queues
- No store, no IMAP, no web apps

</div>
<div class="card">

### `npm i haraka-suite`

**Everything.** A complete mail system.

- Everything in `haraka`
- Mail store, local delivery, Sieve
- IMAP, POP3, JMAP, CalDAV, CardDAV, ManageSieve
- Webmail and admin UI
- Onboarding, mailing lists, retention, MCP

</div>
</div>

<p class="muted">Both are released together with the same version. A test checks that <code>haraka</code> never reaches a suite package.</p>

---

## Released: 4.0.0-alpha.2

<div class="cols">
<div>

```sh
npm i haraka@next
npm i haraka-suite@next
```

- On haraka/Haraka, branch `v4`
- One version for `haraka`, `haraka-suite`, the libraries `@haraka/smtp`, `@haraka/message-index`, `@haraka/sieve`
  and the add-ons `@haraka/testing`, `@haraka/v3-test-fixtures`, `@haraka/postgres`, `@haraka/otel`
- A Docker image with each release
- Published by the haraka org's release flow: npm trusted publishing with provenance, no stored token

</div>
<div class="card">

### Running on v4 today

- **harakamail.com**: the docs and site, served by Haraka itself (static hosting, ACME), rebuilt when the docs change
- A docs chatbot, a separate v4 service package: about $0.001 a question
- **mail.baudehlo.com**: Rspamd with attachment blocking, the lists service

</div>
</div>

---

<!-- _class: divider -->
<!-- _footer: '' -->

# From v3 to v4

What changes, what stays the same

---

## The core, rewritten

<div class="cols3">
<div class="card">

### Modern runtime

- TypeScript (erasable subset), ESM
- Node ≥ 24.22, no build step in development
- `async`/`await` everywhere; no callback chains

</div>
<div class="card">

### Clean layers

- Protocol engines with no I/O (SMTP, IMAP, JMAP, …)
- A kernel of services with explicit seams
- Supervisor + workers, `reusePort` on Linux

</div>
<div class="card">

### Built to be tested

- ~8,000 tests, ≥ 95% coverage everywhere
- Fuzzers, crash kits, protocol conformance
- CI on Node 24, 26 and 27-nightly

</div>
</div>

---

## Your v3 plugins still run

<div class="cols">
<div>

- v3 plugins load **unchanged** through a compatibility layer: the v3 hook runner, `next()`, `connection`, `transaction`, notes, results
- An installed `haraka-plugin-<name>` **wins over** v4's built-in of the same name
- v3 `config/` directories and keys are read as before
- The v3 CLI flags work: `-c`, `-i`, `-o`, `--qstat`, `--qunstick`
- `haraka-test-fixtures` tests run against the v4 layer

</div>
<div class="card">

### Proven on a real project

A production v3 project was ported with **no plugin or config change**:

- 162 of 162 of its tests pass
- Docker image builds and boots healthy
- Runs on the MTA package alone

### In sync with v3

Through v3 master #3724: the domain table and `route` hook, HELO and rDNS rules, AUTH only after TLS, npm auth plugins, NUL in DATA refused.

</div>
</div>

---

## A new plugin system, alongside

```ts
import { tempfail } from "haraka/core";
import { definePlugin, valueFile } from "./define.ts";

// v3's toobusy, as a native v4 plugin (the real one, slightly trimmed)
export const toobusy = definePlugin<number>({
  name: "toobusy",
  config: { file: "toobusy.maxlag", schema: valueFile(70) },
  setup(env) {
    lags = lagMeter();
    env.onShutdown(() => lags.stop());
  },
  hooks: {
    connect(ctx) {
      if (lags.lag() <= ctx.config) return;
      return tempfail(421, "4.3.2", "Too busy; please try again later", {
        disconnect: true,
      });
    },
  },
});
```

<div class="cols3">
<div class="card">Typed hooks and verdicts</div>
<div class="card">Typed, validated config</div>
<div class="card">Services by reference, not globals</div>
</div>

---

## Config that can't surprise you

The v4 schema loader now ships upstream as **`@haraka/config/schema`** (`@haraka/config` 2.1).

<div class="cols">
<div>

- One schema per file: types, defaults, bounds
- A bad edit is **refused**; the running config stays
- Changes that need a restart say so
- `HARAKA_*` environment overrides
- `${env:NAME}` and `${file:path}` references for secrets
- JSON Schema export for editors and CI

</div>
<div>

```ini
; smtp.ini
[main]
listen = [::]:25, [::]:587
nodes = cpus
max_in_memory = 25MB

[tls]
key = ${file:/etc/haraka/tls/key.pem}
```

</div>
</div>

---

## v3 and v4 at a glance

|                  | v3                       | v4                                                          |
| ---------------- | ------------------------ | ----------------------------------------------------------- |
| Language         | JavaScript, callbacks    | TypeScript, promises                                        |
| Plugins          | v3 hooks                 | v3 hooks unchanged, plus typed native plugins               |
| Config           | INI / JSON / YAML        | the same files, plus typed schemas and validated hot reload |
| Queue durability | no fsync                 | fsync before every `250` (default)                          |
| Queue stores     | files                    | files, SQLite, Postgres / YugabyteDB                        |
| Large messages   | spooled to disk          | streamed through every step, spool encrypted                |
| Outbound limits  | per domain               | per MX site and egress IP, shaping, automatic backoff       |
| TLS outbound     | STARTTLS                 | plus post-quantum key exchange, DANE, MTA-STS, REQUIRETLS   |
| Mailboxes        | pair with another server | optional suite: IMAP, JMAP, DAV, webmail                    |
| Licence          | MIT                      | MIT                                                         |

<p class="muted">Every behaviour difference is listed in <code>v3-to-v4.md</code>, with the reason.</p>

---

## Performance against v3, KumoMTA and Stalwart

Same EC2 pair, load generator and messages. "No fsync": the server answers `250` before the message is on disk.

| Workload                               | Haraka v3 (no fsync) | v4 (durable) | v4 (no fsync) | KumoMTA (durable) | Stalwart (no fsync) |
| -------------------------------------- | -------------------: | -----------: | ------------: | ----------------: | ------------------: |
| SMTP in → relay, 2 KB, delivered msg/s |                3,107 |        2,612 |     **8,471** |             1,210 |               6,265 |
| The same with STARTTLS, msg/s          |                1,921 |        2,174 |         3,093 |             1,297 |           **3,775** |
| Outbound drain, 20k × 4 KB, msg/s      |                4,287 |        8,786 |    **14,771** |              323¹ |               5,353 |
| Peak memory, relay (MB)                |                2,930 |        1,323 |         1,750 |           **123** |                 717 |

<p class="muted">Medians. ¹ KumoMTA's drain ranged 320–7,527 msg/s across runs. Full method, Postfix and Dovecot rows,
and min–max ranges in docs/BENCHMARKS.md.</p>

---

## Relay: SMTP in → spool → relay

![w:1120](images/bench-relay.png)

<p class="muted">2 KB messages, 50 sessions, 100 messages per session. Hatched bars do not fsync before the <code>250</code>: Haraka v4 with fsync off, Haraka v3 and Stalwart.</p>

---

## Outbound drain: 20,000 queued messages

![w:1120](images/bench-drain.png)

<p class="muted">4 KB messages to one sink. Hatched bars do not fsync before the <code>250</code>: Haraka v4 with fsync off, Haraka v3 and Stalwart.</p>

---

<!-- _class: divider -->
<!-- _footer: '' -->

# The mail server

Inbound, outbound and everything in between

---

## Inbound: trust, filtering, routing

<div class="cols3">
<div class="card">

### Authentication

- Native SPF, DKIM, DMARC, ARC
- `Authentication-Results` stamping
- Skips authenticated and relayed sessions
- ARC-seals mail it forwards

</div>
<div class="card">

### Filtering

- rspamd and ClamAV clients
- Junk filing into the user's Junk folder
- Connection bans and rate limits
- Every v3 filter plugin from npm

</div>
<div class="card">

### Routing

- One domain table: the directory, or `config/host_list`
- A `route` hook on every delivery attempt
- LMTP, smarthost or MX per destination
- Same API as v3 (#3716)

</div>
</div>

---

## Transport security

<div class="cols">
<div>

- **Post-quantum TLS** key exchange (X25519MLKEM768) where OpenSSL supports it
- MTA-STS, DANE and REQUIRETLS outbound
- TLS-RPT reports
- `tls=required` / verified per destination, v3 keys honoured
- Client certificates for outbound
- OCSP stapling
- Automatic certificates with ACME

</div>
<div class="card">

### Safe by default

- All 34 v3 security advisories checked: a regression test per GHSA id
- Every protocol engine fuzzed
- Smuggling defences: bare CR/LF, NUL in DATA, pipelining after DATA, STARTTLS buffer discard
- AUTH only after TLS: SMTP, IMAP, POP3, ManageSieve
- Bounded memory for every input
- SSRF guard on every outbound HTTP call

</div>
</div>

---

## Outbound and bulk sending

<div class="cols wide">
<div class="card">

### Delivery controls

- Limits per **egress IP and MX site** (every Google domain shares one)
- IP pools with warm-up; shaping rules in YAML, importable from KumoMTA
- Automatic backoff on 421s, shared across a cluster
- Inject API with SES / KumoMTA templates; suppression lists, bounce categories
- File, **SQLite** or **Postgres / YugabyteDB** queue
- Delivery events to webhooks, S3 or NDJSON

</div>
<div class="shot">

![w:660](images/admin-bulk-queue.png)

<p class="muted">The admin UI's bulk queue by MX site: suspend, retry, move or bounce a whole group.</p>

</div>
</div>

---

## Bulk sending against KumoMTA

<p class="muted">60,000-recipient campaigns over HTTP to a simulated ISP with per-site limits. Both sync to disk before answering.</p>

|                                            |   Haraka v4 |           KumoMTA |
| ------------------------------------------ | ----------: | ----------------: |
| Open campaign, delivered msg/s             |   **1,335** |               853 |
| CPU per message, open campaign (ms)        |    **0.79** |              1.42 |
| Shaped campaign (300/s per site), msg/s    |         736 |               740 |
| Busiest second ÷ the site's limit          |    **1.04** |              1.08 |
| Injection, recipients/s                    | **11,400+** |              ~840 |
| `421` replies drawn by a provider throttle |      **74** |           ~29,000 |
| 1M deferred: re-attempted after a restart  |       **0** | 580,000–1,000,000 |
| 1M deferred: disk                          |  **3.6 GB** |           21.9 GB |
| Peak memory: campaign / 1M deferred (MB)   | 532 / 1,578 |     **145 / 258** |

<p class="muted">Medians of 3 runs, EC2 c7i.4xlarge pair; v4 with 2 workers on SQLite (1M rows: 16). KumoMTA restarts faster and
recovered from a suspension in 4 s (v4: 32 s). Method and all rows in docs/BENCHMARKS-BULK.md.</p>

---

<!-- _class: divider -->
<!-- _footer: '' -->

# The suite

A complete mail system in one install

---

## Every protocol your clients speak

<div class="cols">
<div>

### Mail

- **IMAP4rev2** with CONDSTORE, QRESYNC, NOTIFY, MOVE, METADATA, QUOTA, ACL, COMPRESS, …
- **POP3**
- **JMAP**: mail, submission, sharing, quotas, push over WebSocket and Web Push
- SMTP submission on 587 / 465

</div>
<div>

### Calendars, contacts, filters

- **CalDAV / CardDAV** with scheduling
- iMIP invitations from mail
- **JMAP** calendars and contacts
- **Sieve** (40+ extensions) and **ManageSieve**
- Vacation, forwarding with SRS and ARC

</div>
</div>

<p class="muted">IMAP tested with Dovecot's imaptest and with Apple Mail and iOS Mail.</p>

---

## Webmail

<div class="cols shot">
<div>

![w:540](images/webmail-inbox.png)

</div>
<div>

![w:540](images/webmail-calendar.png)

</div>
</div>

- Mail, calendar, contacts and filters; fast and mobile-friendly
- **S/MIME** sign, verify, encrypt, decrypt; shared folders; signed Apple configuration profiles

---

## Admin UI

<div class="cols wide">
<div>

- Domains, users, groups, roles, tenants
- **DNS doctor** with plain-language fixes
- DKIM keys with safe rotation
- Bulk queue, egress IPs, shaping, suppression
- Retention, legal hold, mailing lists
- Passkeys, TOTP, app passwords

</div>
<div class="shot">

![w:660](images/admin-accounts.png)

</div>
</div>

---

## From zero to working mail

<div class="cols">
<div>

```sh
npx haraka-suite quickstart example.com
```

- Generates config, accounts and DKIM keys
- Orders certificates with ACME
- Detects your DNS host from SOA / NS
- **Publishes records** to Route 53 or Cloudflare, with a preview
- Checks every domain hourly and warns in plain language

</div>
<div class="card">

### The DNS doctor catches

- Missing or duplicate SPF, SPF over 10 lookups
- DMARC enforced before DKIM verifies
- MX pointing elsewhere, CNAME at the apex
- Missing PTR (with the AWS command to fix it)
- Port 25 blocked outbound

</div>
</div>

---

## Storage you choose

<div class="cols3">
<div class="card">

### Mail store

- **SQLite** by default, one file per shard
- **Postgres** for many hosts
- Per-user and shared mailboxes

</div>
<div class="card">

### Bodies and search

- Files, packed segments, or **S3**
- Full-text search: SQLite FTS5 or Postgres
- Encryption at rest: your storage's (S3, RDS, EBS)

</div>
<div class="card">

### Lifecycle

- Retention policies per tenant, user, folder
- Archive to S3 before deletion
- Legal hold with an audit trail
- Mailbox export for offboarding

</div>
</div>

---

## Mailing lists

<div class="cols">
<div>

- A public homepage per list, with double opt-in subscribe
- **Archive posts** is a checkbox: the archive is a mailbox shared with members over IMAP, JMAP and webmail
- Web archive: off, members only, or public
- Moderation, bounce processing
- RFC 2369 / 8058 headers, one-click unsubscribe
- DMARC-safe From rewrite, ARC sealing

</div>
<div class="shot">

![h:500](images/admin-mailing-list.png)

</div>
</div>

---

## Migration and AI assistants

<div class="cols">
<div class="card">

### Migration

- An `imapsync` guide, tested end to end
- Operator impersonation for migrations (off by default)
- CalDAV, CardDAV and Sieve moves too

</div>
<div class="card">

### MCP server

- AI assistants work with mail, calendars and contacts
- With the user's own permissions
- Threat-modelled

</div>
</div>

---

## Observability: metrics and traces

<div class="cols">
<div class="card">

### Prometheus metrics

- `/metrics` on the admin listener: 70+ metrics
- Sessions and latency for SMTP, IMAP, POP3, JMAP and DAV
- Queue depth and delivery outcomes per provider group
- TLS versions and groups (post-quantum included), AUTH, bans
- SPF / DKIM / DMARC results, shaping state, certificate expiry
- Low cardinality: no address, domain or user as a label

</div>
<div class="card">

### OpenTelemetry traces

- Opt-in `@haraka/otel`, exported over OTLP/HTTP
- One trace per session: connection → transaction → hooks → queue → every delivery attempt
- A trace follows its message across processes
- Log lines carry the same `trace_id`
- Check results, decisions and crashes as span events
- Built on `node:diagnostics_channel`: free when off

</div>
</div>

---

## Built to operate

<div class="cols">
<div>

- Prometheus metrics and OpenTelemetry traces (previous slide)
- Structured logs with session and trace IDs
- Every event on `node:diagnostics_channel` for your own tooling
- Graceful drain and reload, multi-process supervisor
- `haraka config check`: every config file, services resolved as boot does
- Docker image, systemd, one config directory

</div>
<div class="card">

### Scale out when you need to

- Postgres store and Postgres / YugabyteDB queue
- Shared queue with S3 bodies: a dead node's mail keeps moving
- Shaping state shared across hosts
- Per-node queues by default, like every MTA

</div>
</div>

---

## Licence and principles

<div class="cols">
<div>

- **MIT**, like Haraka has always been
- Every dependency MIT-compatible, checked in CI
- Clean-room: no GPL / AGPL mail server source read
- Standards first: every protocol behaviour traced to its RFC
- v3 compatibility is a feature, not an afterthought

</div>
<div class="card">

<div class="big">MIT</div>

Use it, embed it, sell it, fork it.
No copyleft, no open-core split, no "enterprise edition".

</div>
</div>

---

<!-- _class: lead -->
<!-- _paginate: false -->
<!-- _footer: '' -->

# Haraka v4

## The MTA you know, the mail system you need

`npm i haraka@next` · `npm i haraka-suite@next`

**harakamail.com · github.com/haraka/Haraka (branch v4)**
