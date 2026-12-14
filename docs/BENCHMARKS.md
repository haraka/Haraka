# Benchmarks: Haraka v4 against Haraka v3, Postfix, KumoMTA, Stalwart, Dovecot (EC2, Linux)

With charts: [BENCHMARKS.html](BENCHMARKS.html), generated from this file by `npm run bench:html`.

Every server ran black box (its official container or distribution package, its own
documentation for configuration and tuning); no source of an AGPL/GPL/EPL server was read. Configs, scripts and every
setting with its documentation link: [bench/ec2/](../bench/ec2/) and
[bench/ec2/COMPETITORS.md](../bench/ec2/COMPETITORS.md). This page shows the latest run of each server only.

## Method

- Hardware: two c7i.4xlarge (Intel Xeon Platinum 8488C, 16 vCPU, 32 GiB, non-burstable) in one cluster placement
  group in us-east-2a; Ubuntu 24.04, kernel 7.0.0-1018-aws; each with a 100 GB gp3 data volume (6,000 IOPS, 400 MB/s,
  ext4, `noatime`). One box runs the server under test, the other the load generator, the SMTP sink and imaptest.
- One server at a time, a fresh server and data directory per run, median and min–max. Competitors: run
  hv4b-20261202T003446Z (2026-12-02 00:38–03:28 UTC), 5 repetitions with the server order rotated. Haraka v4: run
  hv4b-20261203T143548Z (2026-12-03 14:35–15:26 UTC), 3 repetitions per setting, on a new pair of the same instance
  type.
- The same load generator (`bench/smtpgen`, Node) and the same messages for every server; every message has its own
  Message-ID. Relays deliver to one sink on the load generator (the v4 SMTP engine, PIPELINING, no TLS).
- CPU: the server container's cgroup `cpu.stat usage_usec` (every process of the server, exited ones too). Memory:
  peak cgroup `anon` bytes sampled every 0.5 s.
- Durability: every server syncs accepted mail before its 250, as its documentation describes, except where noted (table
  below, checked with strace). v4's opt-in `deliver.ini [main] direct_local` skips the queue file for local mail: the
  store still commits the message (and syncs it when `store.ini fsync` is on) before the 250, so durability matches the
  queued path. No spam, DKIM, DMARC or antivirus filtering anywhere. STARTTLS rows use the same self-signed X.509 v3
  certificate. Each server is tuned per its own published performance documentation (settings and links in
  COMPETITORS.md) and may use every core.
- Versions: Haraka v4 at `f3af5522` (main with Levers 1–3, perf-storage, perf-ingest, perf-r2 and the security fixes of
  2026-12-03) running compiled `dist/*.js` (`USE_DIST=1`, zero runtime `.ts` stripping, matching the production Docker
  image), Haraka v3.4.2 (npm), Node 24.22.1 for both (container `node:24.22.1-bookworm-slim`); Postfix 3.8.6-1ubuntu0.1;
  KumoMTA 2026.09.29-b90d8bc1; Stalwart v1.2.2; Dovecot 2.4.5; imaptest (`dovecot/imaptest`, pinned digest).

| server                        | syncs before 250                                                                                | workers                                                                                                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Haraka v4                     | yes (`queue.ini` and `store.ini` `fsync = true`, the defaults)                                  | relay/drain/IMAP: `smtp.ini nodes=cpus` (16), IMAP 4 store processes; mailbox: `nodes=8`, 8 store processes, 8 FTS5 shards (`n8-sp8`) |
| Haraka v4, `direct_local` row | yes (`store.ini fsync = true`; no queue file)                                                   | as v4                                                                                                                                 |
| Haraka v4, `nofsync` row      | **no**: `queue.ini` and `store.ini` `fsync = false` ([guide](guide/README.md#durability-fsync)) | as v4                                                                                                                                 |
| Haraka v3.4.2                 | **no**: its queue cannot fsync                                                                  | `nodes=cpus` (16)                                                                                                                     |
| Postfix                       | yes (1 fsync per message)                                                                       | its default process model (one `smtpd` per connection)                                                                                |
| KumoMTA                       | yes (LocalDisk spool, `flush = true`)                                                           | its default threads (one per core)                                                                                                    |
| Stalwart                      | **no**: no documented setting, RocksDB WAL not synced                                           | one Tokio worker per core                                                                                                             |
| Dovecot (IMAP only)           | yes (LMTP: fsync + fdatasync)                                                                   | its default                                                                                                                           |

## Results

"accepted" is the SMTP acceptance rate during the 10 s load; "delivered" counts messages at the sink (relay) or in the
mailboxes, from the start of the load to the last one; CPU is per accepted (relay) or delivered (mailbox) message.

### SMTP in → spool → relay to the sink, 2 KB, 50 sessions, 100 messages per session

| server            | accepted msg/s         | delivered msg/s     | p50 ms           | p99 ms           | CPU ms/msg          | peak MB             |
| ----------------- | ---------------------- | ------------------- | ---------------- | ---------------- | ------------------- | ------------------- |
| haraka-v4         | 2,765 (2,746–2,787)    | 2,612 (2,585–2,660) | 18.4 (18.2–18.5) | 27.9 (27.6–29.9) | 2.45 (2.43–2.45)    | 1,323 (1,317–1,324) |
| haraka-v4-nofsync | 8,879 (8,822–8,895)    | 8,471 (8,417–8,475) | 5.03 (4.94–5.07) | 16.2 (15.6–18.5) | 1.65 (1.65–1.66)    | 1,750 (1,748–1,803) |
| haraka-v3         | 3,267 (3,103–4,058)    | 3,107 (2,851–3,818) | 15.5 (12.7–16.2) | 25.5 (19.1–29.1) | 2.15 (2.12–2.28)    | 2,930 (2,897–3,019) |
| postfix           | 3,825 (3,794–3,835)    | 3,040 (2,941–3,049) | 12.9 (12.8–12.9) | 20.2 (19.6–20.8) | 1.44 (1.41–1.48)    | 214 (211–224)       |
| kumomta           | 1,267 (1,238–1,623)    | 1,210 (1,160–1,546) | 43.6 (23.2–44.6) | 82.2 (77.2–87.6) | 2.12 (1.78–2.14)    | 123 (121–124)       |
| stalwart          | 26,047 (23,393–27,003) | 6,265 (5,339–7,377) | 1.93 (1.85–2.17) | 3.33 (3.29–3.54) | 0.835 (0.823–0.862) | 717 (664–722)       |

### The same, STARTTLS, one message per session

| server            | accepted msg/s      | delivered msg/s     | p50 ms           | p99 ms           | CPU ms/msg       | peak MB             |
| ----------------- | ------------------- | ------------------- | ---------------- | ---------------- | ---------------- | ------------------- |
| haraka-v4         | 2,279 (2,257–2,283) | 2,174 (2,155–2,176) | 16.8 (16.7–17.2) | 27.6 (27.5–27.9) | 4.44 (4.43–4.45) | 1,809 (1,800–1,812) |
| haraka-v4-nofsync | 3,242 (3,236–3,255) | 3,093 (3,082–3,101) | 5.71 (5.71–5.73) | 18.3 (18.1–18.5) | 4.05 (4.04–4.05) | 1,903 (1,880–1,904) |
| haraka-v3         | 2,035 (2,006–2,071) | 1,921 (1,863–1,968) | 17.1 (16.0–17.3) | 36.5 (33.0–39.1) | 6.35 (6.24–6.78) | 1,823 (1,745–1,942) |
| postfix           | 1,002 (994–1,007)   | 959 (943–965)       | 7.32 (7.16–7.78) | 11.3 (10.6–19.2) | 2.75 (2.61–2.85) | 182 (121–187)       |
| kumomta           | 1,362 (1,300–1,466) | 1,297 (1,234–1,398) | 31.2 (22.3–32.9) | 70.1 (68.1–77.8) | 3.10 (3.01–3.12) | 119 (117–122)       |
| stalwart          | 3,964 (3,861–3,992) | 3,775 (3,677–3,811) | 4.55 (4.52–4.66) | 9.74 (9.33–10.1) | 1.88 (1.85–1.94) | 213 (206–230)       |

### Outbound drain: 20,000 queued 4 KB messages to the sink

| server            | drain msg/s            | drain s          | inject msg/s           | CPU ms/msg          | peak MB             |
| ----------------- | ---------------------- | ---------------- | ---------------------- | ------------------- | ------------------- |
| haraka-v4         | 8,786 (8,467–9,079)    | 2.28 (2.20–2.36) |                        | 1.161 (1.043–1.182) | 1,236 (1,231–1,240) |
| haraka-v4-nofsync | 14,771 (13,957–15,244) | 1.35 (1.31–1.43) |                        | 0.937 (0.908–0.941) | 1,267 (1,254–1,279) |
| haraka-v3         | 4,287 (3,714–4,975)    | 4.67 (4.02–5.38) | 3,548 (3,505–3,612)    | 0.846 (0.824–0.873) | 1,916 (1,890–1,958) |
| postfix           | 8,734 (6,568–8,753)    | 2.29 (2.29–3.04) | 3,537 (3,487–3,553)    | 0.718 (0.712–0.737) | 164 (161–169)       |
| kumomta           | 323 (320–7,527)        | 62.0 (2.66–62.6) | 2,582 (2,367–3,207)    | 1.31 (0.950–1.39)   | 124 (123–129)       |
| stalwart          | 5,353 (4,248–7,060)    | 3.74 (2.83–4.71) | 32,919 (31,293–33,332) | 0.447 (0.443–0.460) | 202 (188–222)       |

The durable v4 row is from run hv4b-20261203T154505Z (6 drains). That
pair was slower than the one of the other v4 rows: it drained the 9,355 msg/s build at 8,615 and ran every build at
higher CPU per message, so this row's rate and CPU are not directly comparable with the `nofsync` row.

### SMTP in → local mailbox, 4 KB, 50 sessions, 1 account

v4: store-sqlite, sharded `blob-pack`, `appendRaw` RPC, sharded FTS5 (all defaults), `n8-sp8` (8 workers, 8 store
processes, 8 FTS5 shards), compiled `dist/*.js`. `direct_local` rows: `deliver.ini [main] direct_local = true` (default
off), the same topology.

| server                            | accepted msg/s         | delivered msg/s     | p99 ms           | CPU ms/msg       | peak MB             |
| --------------------------------- | ---------------------- | ------------------- | ---------------- | ---------------- | ------------------- |
| haraka-v4                         | 2,128 (2,081–2,139)    | 1,867 (1,832–1,874) | 49.7 (48.7–51.1) | 2.28 (2.26–2.29) | 1,291 (1,263–1,338) |
| haraka-v4, `direct_local`         | 1,506 (1,412–1,521)    | 1,388 (1,302–1,398) | 55.9 (53.1–120)  | 1.57 (1.54–1.58) | 1,038 (1,025–1,102) |
| haraka-v4-nofsync                 | 10,091 (9,953–10,197)  | 3,703 (3,678–3,714) | 14.3 (14.1–14.6) | 1.74 (1.70–1.75) | 2,352 (2,257–2,550) |
| haraka-v4-nofsync, `direct_local` | 3,856 (3,828–3,902)    | 3,550 (3,521–3,588) | 30.7 (30.5–31.3) | 1.28 (1.27–1.29) | 1,300 (1,260–1,322) |
| stalwart                          | 24,134 (23,785–24,567) | 1,263 (1,257–1,473) | 3.85 (3.70–3.90) | 1.61 (1.57–1.65) | 1,508 (1,486–1,540) |

### The same, 8 accounts

| server                            | accepted msg/s         | delivered msg/s     | p99 ms           | CPU ms/msg       | peak MB             |
| --------------------------------- | ---------------------- | ------------------- | ---------------- | ---------------- | ------------------- |
| haraka-v4                         | 2,120 (2,112–2,201)    | 1,956 (1,947–2,029) | 58.1 (44.6–58.6) | 3.01 (2.93–3.03) | 1,359 (1,330–1,368) |
| haraka-v4, `direct_local`         | 1,650 (1,366–1,876)    | 1,521 (1,256–1,730) | 72.8 (57.4–96.0) | 2.46 (2.42–2.51) | 1,220 (1,195–1,230) |
| haraka-v4-nofsync                 | 5,325 (4,864–5,496)    | 4,899 (4,476–5,044) | 23.2 (22.8–23.9) | 2.53 (2.42–2.80) | 1,968 (1,610–2,107) |
| haraka-v4-nofsync, `direct_local` | 6,389 (5,700–6,494)    | 5,854 (5,245–5,966) | 27.0 (24.5–38.5) | 1.99 (1.97–2.02) | 1,993 (1,807–2,020) |
| stalwart                          | 10,783 (10,638–10,936) | 7,125 (7,045–7,252) | 7.38 (7.28–7.48) | 1.62 (1.60–1.66) | 780 (773–784)       |

`n16-sp8` (16 workers, 8 store processes) with `direct_local` delivers less than `n8-sp8` in every row: 1,185 and 1,477
msg/s durable (1 and 8 accounts, 2.59 and 3.81 ms CPU), 2,954 and 3,902 msg/s with `fsync = false`.

### IMAP: imaptest stress, 10 clients, 300 s

v4: the `haraka` daemon (`haraka-suite/auth`, `store`, `haraka-suite/imap`; store-sqlite, sharded `blob-pack`, sharded FTS5), 16
workers, 4 store processes, compiled `dist/*.js`, accounts hashed with v4's default scrypt.

| server    | commands/s          | errors                    | CPU ms/command   | peak MB             |
| --------- | ------------------- | ------------------------- | ---------------- | ------------------- |
| haraka-v4 | 665 (632–666)       | 0 (0–0)                   | 11.8 (11.8–12.4) | 1,998 (1,987–2,005) |
| dovecot   | 150 (89.1–168)      | 0 (0–0)                   | 8.88 (8.01–9.12) | 111 (110–113)       |
| stalwart  | 2,534 (2,459–2,607) | 192,123 (186,320–198,060) | 3.82 (3.71–3.94) | 405 (387–408)       |

Stalwart's imaptest run reports ~190,000 error lines in 300 s; its commands per second are not comparable. Every server
verifies the password hash at each LOGIN, which imaptest repeats constantly: Dovecot and Stalwart Argon2id, v4 scrypt
(N = 2^15). Dovecot syncs every change (`mail_fsync = optimized`).

### SMTP acceptance, v4 against v3 (`bench/suite.ts`)

The 05 §8.4 scenarios of `bench/scenarios.json` (SMTP in, no delivery), 5 repetitions on the same instance type, run
2026-12-02 (v4 `main` of that day, before the later performance work). Scenario names: message size, `c50` = 50
sessions, `lockstep`/`pipelined` client, `1msg` one message per session, `noop50` 50 no-op plugins, `realistic` a
typical plugin set.

| scenario            | v3 msg/s            | v4 msg/s         | v3 CPU ms/msg       | v4 CPU ms/msg       |
| ------------------- | ------------------- | ---------------- | ------------------- | ------------------- |
| `2k-lockstep-c50`   | 3076 (3040–3124)    | 6278 (6116–6391) | 0.373 (0.365–0.382) | 0.200 (0.196–0.207) |
| `2k-pipelined-c50`  | 1226 (1226–1227)    | 7306 (7111–7365) | 0.492 (0.487–0.499) | 0.177 (0.172–0.180) |
| `2k-1msg-c50`       | 1228 (1225–1245)    | 1793 (1727–1822) | 0.938 (0.933–0.948) | 0.680 (0.668–0.700) |
| `100k-c50`          | 846 (835–852)       | 3243 (3218–3288) | 1.55 (1.51–1.60)    | 0.470 (0.463–0.478) |
| `5m-c10`            | 25.81 (25.69–25.93) | 141 (139–143)    | 51.31 (50.78–51.69) | 14.25 (14.16–14.38) |
| `starttls-1msg-c50` | 632 (621–643)       | 760 (741–767)    | 2.17 (2.12–2.23)    | 1.52 (1.50–1.56)    |
| `2k-c50-noop50`     | 1518 (1510–1567)    | 3414 (3359–3459) | 0.771 (0.750–0.776) | 0.349 (0.342–0.354) |
| `2k-c50-realistic`  | 862 (846–869)       | 1125 (1118–1139) | 1.42 (1.38–1.43)    | 1.30 (1.27–1.31)    |

### IMAP on a 100k-message mailbox (`conformance/imap/perf.ts`)

v4 only: store-sqlite + blob-fs with the FTS5 index, same run as above. Budgets (08 §10 M4): SELECT ≤ 50 ms, header
SEARCH ≤ 200 ms, no event-loop block over 5 ms in `UID FETCH 1:* (FLAGS)`.

| command            | wall ms             | longest event-loop block ms |
| ------------------ | ------------------- | --------------------------- |
| `select`           | 24.51 (24.21–24.90) | 12.90 (12.57–13.25)         |
| `status`           | 14.01 (13.79–14.89) | 12.43 (12.13–12.68)         |
| `fetch-flags`      | 372 (364–407)       | 5.12 (2.82–6.95)            |
| `search-subject`   | 74.45 (72.38–80.54) | 24.65 (24.30–25.87)         |
| `search-from`      | 43.11 (42.76–43.28) | 23.69 (22.72–23.79)         |
| `search-body-rare` | 30.28 (30.15–30.73) | 21.29 (21.09–21.58)         |
| `search-unseen`    | 92.80 (89.28–101)   | 8.18 (8.12–8.99)            |

## Reading it

- **Haraka v4 against v3.** Like for like (no fsync, 16 workers each): relay 2.7× (8,879 vs 3,267 msg/s), STARTTLS 1.6×
  (3,242 vs 2,035), drain 3.4× (14,771 vs 4,287), at lower CPU on relay (1.65 vs 2.15 ms) and STARTTLS (4.05 vs 6.35 ms)
  and less memory (1.3–1.9 GB vs 1.8–2.9 GB). Even with v4's durable default, v4 beats non-syncing v3 on STARTTLS (2,279
  vs 2,035) and drains 2.0× faster (8,786 vs 4,287), and relays at 0.85× v3's rate (2,765 vs 3,267).
- **Against Postfix** (durable): v4 takes 2.3× the STARTTLS sessions (2,279 vs 1,002 msg/s) and drains at the same rate
  (8,786 vs 8,734). Postfix relays 1.38× v4's durable rate (3,825 vs 2,765), at about 60 % of v4's CPU per relayed message
  (1.44 vs 2.45 ms) and a sixth of its memory (214 MB vs 1.32 GB).
- **Against KumoMTA** (durable): v4 relays 2.2× (2,765 vs 1,267), takes 1.7× the STARTTLS sessions (2,279 vs 1,362) and
  drains faster (KumoMTA's drain is bimodal here); KumoMTA uses less CPU per relayed message (2.1 vs 2.5 ms) and a tenth
  of the memory.
- **Against Stalwart** (Stalwart does not sync): on 1-account mailbox delivery, durable v4 delivers 1.48× non-syncing
  Stalwart (1,867 vs 1,263 msg/s) with less RAM (1,291 vs 1,508 MB); like for like (`fsync = false`), v4 delivers 3,703
  msg/s (2.93×), and 3,550 with `direct_local` at less CPU than Stalwart (1.28 vs 1.61 ms/msg) and 1,300 MB. On 8
  accounts, like-for-like v4 with `direct_local` delivers 5,854 msg/s (0.82× Stalwart's 7,125; 1.99 vs 1.62 ms CPU),
  4,899 without (0.69×); durable v4 delivers 1,956. On relay delivery to the sink, v4 without fsync delivers 8,471 msg/s
  (1.35× Stalwart's 6,265).
- **`direct_local`** cuts CPU per delivered message by 18–31 % and memory in every mailbox row. Durable, it delivers
  22–26 % fewer messages per second (1,388 vs 1,867 and 1,521 vs 1,956): each of the 50 sessions waits for its own
  synced store commit before its 250 (p50 31.5 vs 22.8 ms), so 50 sessions cap the rate near 50 / 31.5 ms. Without fsync
  it delivers +19 % on 8 accounts (5,854 vs 4,899) and −4 % on 1 account (3,550 vs 3,703), and accepted equals
  delivered: no queue backlog.
- **IMAP:** v4 sustains 665 imaptest commands/s (4.4× Dovecot's 150) with zero errors through each server's own daemon
  with hashed passwords, at 11.8 ms CPU per command and 2.0 GB against Dovecot's 8.88 ms and 111 MB. Stalwart's run is
  not comparable (errors).
- **Publishable:** v3 (every row), KumoMTA (relay, STARTTLS, drain), Postfix (STARTTLS), Dovecot (IMAP rate), and
  Stalwart's 1-account mailbox delivery (durable and `nofsync`, with CPU for `direct_local` and memory) and relay
  delivery (`nofsync`); Postfix's durable drain is a tie. Not in v4's favour: Postfix's durable relay rate, every memory and CPU comparison
  with Postfix, KumoMTA and Dovecot, Stalwart's 8-account mailbox rate, CPU and memory, and Stalwart's SMTP acceptance
  rate.

## Caveats (what favours whom)

- **Durability differs.** Stalwart (no documented setting; its RocksDB WAL is written without a sync) and Haraka v3
  (its queue never fsyncs) acknowledge mail before it is on disk. On gp3 a sync costs about a millisecond, so every
  relay and mailbox row favours them against Postfix, KumoMTA, Dovecot and Haraka v4. The `haraka-v4-nofsync` rows
  use v4's `queue.ini` and `store.ini` `fsync = false` settings ([guide](guide/README.md#durability-fsync): a power loss can lose
  accepted mail, a process crash cannot).
- **Separate runs on separate instance pairs.** The competitor rows (5 repetitions) and the v4 run (3 repetitions) ran
  on different c7i.4xlarge pairs in the same AZ; the same server varied by up to a few per cent between such runs.
  v4's durable drain row is from a third pair (hv4b-20261203T154505Z), which ran the same builds about 8 % slower.
- **Logging differs.** Haraka v3 and v4 log at `warn`; Postfix, Stalwart and Dovecot log every message at their
  defaults; KumoMTA writes no delivery logs. This favours Haraka and KumoMTA. (v4 at `info`: +3–10 % CPU per message.)
- **v4's outbound drain starts from a pre-filled queue** (no `hold` that works with workers); the others are filled
  over SMTP while held. `drain_s` counts from the first delivery for every server; the `inject` metric is missing for
  v4.
- **Password hashing differs:** v4 scrypt (N = 2^15, its default), Dovecot and Stalwart Argon2id with their defaults.
- Full-text indexing is on in Stalwart, Dovecot and v4 (FTS5) in the mailbox and IMAP rows.
- KumoMTA relays a multi-recipient message as one delivery per recipient; every bench message has one recipient.
- The relays deliver to the sink in cleartext; the TLS rows measure inbound STARTTLS only.
- One instance type, network storage (gp3). Local NVMe, more cores or another CPU would move the numbers, and not
  equally for every server.
- The load generator is Node (`bench/smtpgen`): it can limit the fastest servers. Its own CPU is on the other box.

## Re-run

```sh
AWS_PROFILE=… AWS_REGION=… BENCH_STEPS=compare bench/ec2/run.sh
# one compare.sh run per line of BENCH_COMPARE_ENV, LABEL to tell settings apart, e.g.:
#   USE_DIST=1 REPS=3 SERVERS='haraka-v4 haraka-v4-nofsync' ROWS='relay-2k-c50 relay-2k-1msg-starttls-c50 outbound-drain' HARAKA_NODES=cpus
#   USE_DIST=1 REPS=3 SERVERS='haraka-v4 haraka-v4-nofsync' ROWS='mailbox-1 mailbox-8' HARAKA_NODES=8 STORE_PROCESSES=8 LABEL=-n8-sp8
#   USE_DIST=1 REPS=3 SERVERS='haraka-v4 haraka-v4-nofsync' ROWS='mailbox-1 mailbox-8' HARAKA_NODES=8 STORE_PROCESSES=8 DIRECT_LOCAL=1 LABEL=-n8-sp8-dl
#   USE_DIST=1 REPS=3 SERVERS='haraka-v4' ROWS='imap-stress' HARAKA_NODES=cpus STORE_PROCESSES=4 LABEL=-n16-dist
#   USE_DIST=1 REPS=3 SERVERS='haraka-v4 haraka-v4-nofsync' ROWS='mailbox-1 mailbox-8' HARAKA_NODES=16 STORE_PROCESSES=8 DIRECT_LOCAL=1 LABEL=-n16-sp8-dl
```

`bench/ec2/run.sh` starts two instances, runs the comparison and deletes everything it created (tagged
`Project=haraka-v4-bench`); results land in `bench/results/ec2-<run>/`. The instance pair costs about USD 1.43 per hour.

Without EC2, `node bench/suite.ts` runs Haraka v4 against the pinned Haraka v3.4.2 on one machine (SMTP scenarios,
outbound drain, mailbox delivery, IMAP on a 100k mailbox, imaptest); `npm run bench` gives the v4/v3 ratios of the SMTP
scenarios and fails on any ratio below 1.0. Set-up, options and how to read the numbers: [bench/README.md](../bench/README.md).
