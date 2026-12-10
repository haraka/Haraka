# Bulk outbound benchmarks: Haraka v4 against KumoMTA (EC2, Linux)

With charts: [BENCHMARKS-BULK.html](BENCHMARKS-BULK.html), generated from this file by `npm run bench:html`.

Bulk sending only: campaigns injected over HTTP, MX delivery to a simulated ISP with per-site limits, a provider's
`421` throttling, and a million deferred messages. Haraka v4 is compared with KumoMTA, the bulk MTA it is measured
against in [plans/bulk-outbound.md](plans/bulk-outbound.md). The general SMTP, mailbox and IMAP comparison is in [BENCHMARKS.md](BENCHMARKS.md).
KumoMTA ran black box (its official image and docs.kumomta.com).

## Method

- Hardware as in BENCHMARKS.md: two c7i.4xlarge (16 vCPU, 32 GiB) in one cluster placement group in us-east-2a, each
  with a 100 GB gp3 data volume (6,000 IOPS, 400 MB/s). The server under test runs alone on one; the other runs the
  injector and the simulated ISP.
- **Simulated ISP** ([bench/bulk/isp.ts](../bench/bulk/isp.ts), built on conformance/outbound/isp-sink.ts): three
  provider sites, `gmail` (20 domains, 2 MX hosts), `outlook` (20, 1) and `yahoo` (10, 2), each an SMTP listener on
  port 25 of its own address, and a DNS server for their MX and A records, which both servers use as their resolver.
  Each site counts every second's accepted, refused (`421`) and deferred (`451`) recipients and its open connections,
  and enforces its own limits: a token bucket of `rate` recipients per second (more get `421 4.7.28`), `connections`
  open connections (more get `421 4.7.0`), and a deferral share (`451 4.3.0` on a recipient's first attempt).
- **Injection** ([bench/bulk/inject.ts](../bench/bulk/inject.ts)): each server's HTTP API, 1,000 recipients per
  request, 8 requests at once: Haraka v4 `POST /api/v1/inject` (`@haraka/bulk-inject`, bearer token), KumoMTA
  `POST /api/inject/v1` (trusted host). The same message for both: a Handlebars subject and a ~2 KB text body with the
  recipient's name; one message per recipient.
- **Exactly once**: every campaign run checks that every recipient was queued and arrived exactly once (distinct
  deliveries = queued, no duplicate); a run that fails is reported as failed.
- Each measured run starts on a fresh server and data directory after 2,000 warm-up recipients. CPU: the cgroup
  `usage_usec` of every container of the server (KumoMTA's tsa-daemon and v4's Postgres included) per delivered
  message, injection included. Memory: peak cgroup `anon`, sampled every 0.5 s. Medians of 3 runs, min–max in
  parentheses (the 1M row ran once, with 2 graceful restarts and 2 `kill -9` restarts).
- Haraka v4 ran from its compiled build in every EC2 run (`USE_DIST=1`: `npm run build`, then `dist/*.js` with no
  TypeScript stripping, as an npm install runs). `bulk.sh` without it runs v4 from source, which the local dry runs did.
- Scripts: [bench/ec2/bulk.sh](../bench/ec2/bulk.sh) (`BENCH_STEPS=bulk bench/ec2/run.sh`); both servers' configuration
  is written from one description, [bench/bulk/profile.ts](../bench/bulk/profile.ts).

## Configuration

| | Haraka v4 | KumoMTA 2026.09.29-b90d8bc1 |
| --- | --- | --- |
| durable spool | `queue.ini store = sqlite` (`@haraka/queue-sqlite`) or `postgres` (postgres:17 on the same box, `max_connections = 200`, `synchronous_commit` on), `fsync = true` | LocalDisk spool, `flush = true` (syncs before the inject response) |
| processes | `smtp.ini nodes = 2`, `4` or `16` (one per CPU) | default threads (one per core) + tsa-daemon |
| per-site limits | `shaping.json`: `max_connections 20`, `max_message_rate 300/s` (shaped scenarios), `max_deliveries_per_connection 100`, a site per MX suffix | `shaping.toml` via `policy-extras.shaping`: `connection_limit 20`, `max_message_rate "300/s"`, `max_deliveries_per_connection 100`, one domain block per site, rolled up to its MX |
| automation | `421 4.7.28` 3× in 1 min → `throttle` to 120/s, or `suspend`, for 30 s | the same rule: `SetConfig max_message_rate 120/s` or `Suspend`, `Threshold "3/min"`, 30 s (tsa-daemon) |
| retries | `[retry] schedule = 10s*100` (1M row: `1d`) | `retry_interval = max_retry_interval = 10s` (1M row: `1d`) |
| other | MTA-STS off, opportunistic TLS (the ISP offers none), `[pool] idle 30s`, log level `warn` | MTA-STS off, `OpportunisticInsecure`, `idle_timeout 30s`, no delivery logs |

KumoMTA's shipped shaping defaults are off (`no_default_files`), so both servers run the same rules. Its `SetConfig`
throttle reaches kumod through the helper's config poll (shaping.lua: a 30 s monitor loop over a 1 min cache), its
`Suspend` over the tsa-daemon's websocket at once.

## Scenarios

| scenario | campaign | sender limits per site | ISP per site |
| --- | --- | --- | --- |
| campaign-shaped | 60,000 recipients, 3 sites | 20 connections, 300 msg/s | 30 connections, 360/s, 2 % deferred once |
| campaign-open | 60,000 recipients, 3 sites | 20 connections | 30 connections |
| reaction-throttle, reaction-suspend | 60,000 recipients, `gmail` | 20 connections, 600 msg/s | 720/s; from 15 s after the first delivery, 150/s for 60 s |
| deferred | 1,000,000 recipients, 2 sites | 20 connections | every attempt `451`; retry in a day |

Delivered msg/s is recipients over the time from the first inject request to the last delivery ("drain"). The rate
and connection columns are the highest (and 95th percentile) one-second rate offered to a site, and the most
connections open to it, over the configured limit. Reaction: time from the start of throttling until the offered rate
stays within 110 % of the ISP's for 3 s; time from its end until a second's deliveries are back to 90 % of the rate
before.

## Results

Three runs, each on its own c7i.4xlarge pair of the same type, 2026-12-09:

| run | Haraka v4 | EC2 run | UTC |
| --- | --- | --- | --- |
| baseline | 1aeb6d0a (main adbef48b) | hv4b-20261209T025502Z | 02:55–06:37 |
| re-run | b997d335 (main b7c86d9a: the fixes below) | hv4b-20261209T063858Z | 06:39–09:48 |
| final | 1eac5218 (main: worker shares, lease and event export changes since the re-run) | hv4b-20261209T134301Z | 13:43–14:27 |

KumoMTA is the same build in all three. Every re-run and final campaign arrived exactly once; baseline rows on the
Postgres queue lost and repeated recipients (see the findings). The final run repeated only the campaigns and event
export; the reaction and 1M rows below are the re-run's.

### Campaigns

![Campaigns: delivered msg/s, CPU per message, peak memory (final run)](images/bulk-campaign.png)

**campaign-shaped**

| server | run | delivered msg/s | drain s | inject msg/s | peak 1-s rate ÷ limit | p95 ÷ limit | peak conns ÷ limit | CPU ms/msg | peak MB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Haraka v4, 2 workers | final | 736 (735–736) | 81.5 (81.5–81.6) | 11,644 (11,507–11,682) | 1.04 (1.02–1.04) | 1.02 (1.01–1.02) | 1.00 | 1.10 (1.10–1.12) | 532 (484–543) |
| Haraka v4, 4 workers | final | 731 (730–733) | 82.1 (81.9–82.2) | 13,733 (13,547–14,293) | 1.03 | 1.01 | 1.00 | 1.38 (1.37–1.42) | 734 (703–753) |
| Haraka v4, 16 workers | final | 698 (695–703) | 85.9 (85.3–86.3) | 13,547 (12,183–13,941) | 1.02 (1.02–1.04) | 1.00 | 1.00 | 1.66 (1.66–1.68) | 1,360 (1,344–1,404) |
| KumoMTA | final | 740 (713–740) | 81.1 (81.1–84.1) | 843 (822–856) | 1.08 (1.07–1.12) | 1.07 (1.04–1.07) | 0.50 (0.45–0.50) | 1.53 (1.53–1.63) | 145 (144–145) |
| Haraka v4, 4 workers | re-run | 708 (705–708) | 84.8 (84.8–85.2) | 12,889 (12,497–12,959) | 1.00 | 0.99 (0.98–0.99) | 0.90 | 1.51 | 777 (756–823) |
| Haraka v4, 16 workers | re-run | 617 (615–620) | 97.2 (96.8–97.5) | 13,095 (11,639–13,465) | 0.90 (0.89–0.91) | 0.88 | 0.80 (0.80–0.85) | 2.35 (2.33–2.40) | 1,475 (1,467–1,509) |
| Haraka v4, Postgres queue | re-run | 729 (728–730) | 82.3 (82.1–82.5) | 25,478 (24,550–27,125) | 1.01 | 1.01 | 0.80 | 6.18 (6.13–6.22) | 1,946 (1,937–2,073) |
| Haraka v4, Postgres, max_connections 100 | re-run | 728 | 82.4 | 26,525 | 1.01 | 1.01 | 0.80 | 6.30 | 1,950 |
| KumoMTA | re-run | 713 (713–731) | 84.1 (82.1–84.1) | 821 (820–831) | 1.10 (1.09–1.10) | 1.07 (1.04–1.07) | 0.45 (0.45–0.50) | 1.67 (1.57–1.71) | 150 (146–154) |
| Haraka v4, 4 workers | baseline | 413 (406–432) | 145 (139–148) | 460 (446–480) | 1.25 (1.07–1.32) | 0.92 (0.67–0.93) | 1.00 | 2.08 (1.91–2.10) | 417 (387–432) |
| Haraka v4, 16 workers | baseline | 412 (397–419) | 145 (143–151) | 456 (433–462) | 1.20 (1.17–1.32) | 0.80 (0.75–0.86) | 1.00 | 2.68 (2.64–2.98) | 1,191 (1,182–1,194) |
| Haraka v4, Postgres queue | baseline | 756 (720–760) | 79.4 (77.8–83.4) | 1,430 (1,424–1,674) | 1.41 (1.41–1.51) | 1.02 (1.02–1.03) | 1.00 | 7.35 (7.24–7.47) | 1,644 (1,604–1,703) |
| KumoMTA | baseline | 733 (689–736) | 81.8 (81.5–87.1) | 835 (796–837) | 1.10 (1.02–1.19) | 1.07 (0.99–1.13) | 0.45 | 1.78 (1.51–1.79) | 154 (105–161) |

**campaign-open**

| server | run | delivered msg/s | drain s | inject msg/s | peak 1-s rate ÷ limit | p95 ÷ limit | peak conns ÷ limit | CPU ms/msg | peak MB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Haraka v4, 2 workers | final | 1,335 (1,322–1,342) | 44.9 (44.7–45.4) | 11,418 (11,115–11,788) | – | – | 1.00 | 0.79 (0.78–0.79) | 507 (501–527) |
| Haraka v4, 4 workers | final | 1,221 (1,216–1,224) | 49.1 (49.0–49.3) | 14,663 (14,164–14,742) | – | – | 1.00 | 1.04 (1.03–1.04) | 800 (780–823) |
| Haraka v4, 16 workers | final | 1,082 (1,073–1,090) | 55.5 (55.1–55.9) | 12,810 (12,576–13,078) | – | – | 1.00 | 1.30 (1.29–1.31) | 1,373 (1,331–1,391) |
| KumoMTA | final | 853 (849–861) | 70.4 (69.7–70.7) | 853 (849–861) | – | – | 0.15 (0.15–0.20) | 1.42 (1.41–1.48) | 144 (142–144) |
| Haraka v4, 4 workers | re-run | 1,155 (1,149–1,160) | 52.0 (51.7–52.2) | 12,542 (12,410–13,708) | – | – | 1.00 | 1.19 (1.17–1.19) | 761 (721–774) |
| Haraka v4, 16 workers | re-run | 838 (832–840) | 71.6 (71.4–72.1) | 12,664 (12,053–13,061) | – | – | 1.00 | 2.09 (2.07–2.10) | 1,475 (1,442–1,528) |
| Haraka v4, Postgres queue | re-run | 2,266 (2,260–2,292) | 26.5 (26.2–26.5) | 22,075 (21,544–22,165) | – | – | 1.00 | 5.12 (5.02–5.13) | 2,260 (2,247–2,301) |
| Haraka v4, Postgres, max_connections 100 | re-run | 2,260 | 26.5 | 22,539 | – | – | 1.00 | 5.01 | 2,111 |
| KumoMTA | re-run | 846 (844–855) | 71.0 (70.2–71.1) | 846 (844–855) | – | – | 0.15 | 1.55 (1.46–1.57) | 144 (142–147) |
| Haraka v4, 4 workers | baseline | 479 (476–497) | 125 (121–126) | 482 (479–509) | – | – | 1.00 | 1.91 (1.80–1.94) | 429 (376–448) |
| Haraka v4, 16 workers | baseline | 468 (434–476) | 128 (126–138) | 475 (437–476) | – | – | 1.00 | 2.49 (2.47–2.76) | 1,185 (1,175–1,229) |
| Haraka v4, Postgres queue | baseline | 1,352 (1,216–1,362) | 44.3 (44.0–49.3) | 1,364 (1,229–1,394) | – | – | 1.00 | 6.44 (6.25–6.61) | 1,745 (1,723–1,987) |
| KumoMTA | baseline | 850 (849–855) | 70.6 (70.2–70.7) | 850 (849–855) | – | – | 0.20 (0.15–0.20) | 1.55 (1.47–1.56) | 101 (100–144) |
### Reaction to a provider's `421 4.7.28` throttling

![Delivered and refused per second at the throttled site (re-run, repetition 2)](images/bulk-reaction.png)

**reaction-throttle**

| server | run | msg/s before | back-off s | 421 replies | msg/s during | recovery s |
| --- | --- | --- | --- | --- | --- | --- |
| Haraka v4, 16 workers | re-run | 564 (558–566) | 2 | 74 (50–75) | 129 | 32 |
| KumoMTA | re-run | 633 (633–646) | – | 29,351 (28,673–29,953) | 158 (158–159) | 1 |
| Haraka v4, 16 workers | baseline | 439 (363–447) | 2 | 458 (449–508) | 130 | 32 |

**reaction-suspend**

| server | run | msg/s before | back-off s | 421 replies | msg/s during | recovery s |
| --- | --- | --- | --- | --- | --- | --- |
| Haraka v4, 16 workers | re-run | 565 (558–569) | 1 | 54 (37–65) | 13.7 (13.3–13.8) | 32 |
| KumoMTA | re-run | 626 (625–633) | 2 | 2,334 (2,206–2,366) | 20.7 (20.3–22.4) | 4 (4–6) |
| Haraka v4, 16 workers | baseline | 412 (349–426) | 1 (1–2) | 42 (30–54) | 13.1 (12.7–13.9) | 32 |

KumoMTA's baseline reaction rows are left out: its tsa-daemon had crashed at start (Caveats). KumoMTA's throttle row:
the offered rate never came within 110 % of the ISP's during the 60 s (back-off "–"), so its "recovery" is only
the ISP taking its full rate again.

### Event export CPU (Haraka v4, campaign-open)

| server | run | delivered msg/s | CPU ms/msg | peak MB |
| --- | --- | --- | --- | --- |
| Haraka v4, 4 workers | final | 1,221 (1,216–1,224) | 1.04 (1.03–1.04) | 800 (780–823) |
| Haraka v4, 4 workers, export to NDJSON file | final | 1,215 (1,209–1,215) | 1.10 (1.08–1.10) | 888 (863–895) |
| Haraka v4, 4 workers, export to webhook | final | 1,218 (1,212–1,223) | 1.10 (1.10–1.12) | 898 (819–923) |
| Haraka v4, 16 workers | final | 1,082 (1,073–1,090) | 1.30 (1.29–1.31) | 1,373 (1,331–1,391) |
| Haraka v4, 16 workers, export to webhook | final | 1,062 (1,059–1,072) | 1.42 (1.40–1.43) | 1,605 (1,596–1,661) |
| Haraka v4, 16 workers | re-run | 838 (832–840) | 2.09 (2.07–2.10) | 1,475 (1,442–1,528) |
| Haraka v4, 16 workers, export to NDJSON file | re-run | 787 (784–788) | 2.35 (2.33–2.37) | 1,610 (1,608–1,779) |
| Haraka v4, 16 workers, export to webhook | re-run | 789 (785–791) | 2.42 (2.40–2.46) | 1,638 (1,636–1,667) |
| Haraka v4, 16 workers | baseline | 468 (434–476) | 2.49 (2.47–2.76) | 1,185 (1,175–1,229) |
| Haraka v4, 16 workers, export to NDJSON file | baseline | 465 (449–465) | 2.73 (2.70–2.80) | 1,216 (1,207–1,229) |

Final, 4 workers: +0.056 ms per message to an NDJSON file (+5.4 %), +0.060 ms to the HTTPS webhook (+5.8 %); 16
workers to the webhook: +0.126 ms (+9.7 %). The delivered rate does not change at 4 workers. The baseline's webhook
rows are left out: the bench waited out a stall after every run, which inflated their CPU.

### A million deferred messages

![1M deferred: memory, fill time, restart to a new delivery, re-attempts (re-run)](images/bulk-deferred.png)

| server | run | fill s | inject msg/s | CPU ms/msg | peak MB, filling | MB with 1M deferred | disk MB | WAL MB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Haraka v4, 16 workers | re-run | 1,455 | 6,746 | 1.86 | 1,758 | 1,578 | 3,609 | 2 |
| Haraka v4, Postgres queue | re-run | 681 | 5,622 | 7.46 | 4,494 | 2,718 | 5,073 | – |
| KumoMTA | re-run | 1,287 | 777 | 1.68 | 1,238 | 258 | 21,906 | – |
| Haraka v4, 16 workers | baseline | 2,227 | 491 | 2.28 | 1,698 | 1,517 | 88,303 | – |

Restarts on the full queue (re-run: 2 graceful and 2 `kill -9` per server; "new message delivered" is a fresh
injection to a site that accepts, timed from the start; "1M back in the queue" is the server's own count, read from
outside: v4's queue rows, KumoMTA's `scheduled_count_total`):

| server | restart | run | HTTP ready s | new message delivered s | 1M back in the queue s | deferred messages re-attempted | MB after restart |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Haraka v4, 16 workers | graceful | re-run | 1.05 (0.96–1.13) | 3.97 (1.99–5.96) | 4.02 (2.03–6.00) | 0 | 972 (970–975) |
| Haraka v4, 16 workers | kill -9 | re-run | 1.15 (1.15–1.16) | 4.06 (1.99–6.13) | 4.10 (2.03–6.17) | 0 | 965 (962–968) |
| Haraka v4, Postgres queue | graceful | re-run | 1.15 (1.15–1.16) | 4.04 (1.91–6.17) | 4.16 (2.02–6.29) | 0 | 1,175 (1,174–1,176) |
| Haraka v4, Postgres queue | kill -9 | re-run | 1.16 (1.15–1.16) | 4.39 (2.56–6.21) | 4.50 (2.68–6.32) | 0 | 1,180 (1,179–1,180) |
| KumoMTA | graceful | re-run | 0.34 (0.33–0.35) | 1.24 (1.21–1.27) | 555 (213–897) | 789,850 (579,700–1,000,000) | 4,830 (409–9,252) |
| KumoMTA | kill -9 | re-run | 0.34 (0.33–0.34) | 1.27 (1.22–1.33) | 897 (812–983) | 1,000,000 | 1,166 (575–1,756) |
| Haraka v4, 16 workers | graceful | baseline | 1.24 (0.94–1.53) | 127 | 426 (391–460) | 0 | 688 (680–697) |
| Haraka v4, 16 workers | kill -9 | baseline | 0.95 | 126 (126–127) | 402 (400–404) | 0 | 672 |

## Found and fixed during the benchmark

The baseline (main adbef48b, run as 1aeb6d0a) found these; the re-run ran on main b7c86d9a, which
has the fixes.

- Injection capped at ~460 recipients/s whatever the worker count: bulk-inject wrote one queue commit per recipient
  into one SQLite file that every worker writes. Fixed: a request's recipients go in one commit (`enqueueMany`).
- The SQLite queue's write-ahead log was never reset under 16 workers: after the 1M fill it was 86.8 GB next to a
  1.45 GB database, and after each restart the first new message took 127 s to arrive. Fixed: the WAL is bounded
  (2 MB after the re-run's fill).
- The Postgres queue with 16 workers × a pool of 10 against Postgres's default `max_connections = 100`: connections
  were refused, bulk-inject answered ~900 recipients of a campaign as failed that it had queued, and a failed outcome
  write re-sent mail: 46, 3 and 9 recipients arrived twice. Fixed: the pool waits for a connection, a committed call is
  never answered as failed, and a failed outcome write does not re-send. A re-run at `max_connections = 100` delivered
  every recipient exactly once; the bench sizes Postgres at 200 (16 × 10 plus headroom).
- Found in the local dry runs, before the baseline: a shaping scope crash in the outbound scheduler, a burst of `421`s
  escalating one automation override 8 times, and workers' rounded-up shares of a site's connection limit adding up
  past it (16 workers: 32 connections to a site limited to 20). Fixed in adbef48b.

## Reading it

v4's headline rows are the final run's compiled build with 2 workers, its best worker count on the SQLite queue.

- **Where KumoMTA wins.** Memory: 145 MB against v4's 507–532 MB (2 workers); with a million deferred messages 258 MB
  against 1,578 MB (16 workers, re-run). Restart with 1M deferred: KumoMTA answers in 0.3 s and delivers new mail
  within ~1.2 s while it reads its spool back; v4 takes ~1 s and 2–6 s. Fill of the 1M queue: 1,287 s against v4's
  1,455 s (both paced by the ISP's deferrals over 20 connections per site). After a provider's suspension ends,
  KumoMTA recovered in 4 s, v4 in 32 s: both fired their rule again while the provider still throttled, and v4 doubles
  a repeat's 30 s duration, KumoMTA keeps it.
- **Where Haraka v4 wins.** Rate: 1,335 msg/s on the open campaign against KumoMTA's 853 (1.56×) at 0.79 against 1.42
  ms CPU per message; the shaped campaign at the same rate (736 vs 740 msg/s, drain 81.5 vs 81.1 s) at 1.10 against
  1.53 ms. Injection: 11,400–14,700 recipients/s against ~840 (both sync before answering). Limits: v4 offered a site
  at most 1.04× its rate in any second (95th percentile 1.02×) and never opened more connections than allowed; KumoMTA
  1.08× (1.07×). Throttling: v4 backed off in 2 s with 74 refusals; KumoMTA's `SetConfig` throttle had not applied when
  the provider stopped 60 s later, so it drew ~29,000 `421` replies (its 10 s retries add to them). Restart with 1M
  deferred: v4 re-attempts none of them (each keeps its next-attempt time); KumoMTA re-attempted 580,000–1,000,000
  after every restart, took 3.5–16 min to have them all scheduled again, and held up to 9.2 GB meanwhile. Disk: 3.6
  GB for v4's million (5.1 GB on Postgres) against KumoMTA's 21.9 GB LocalDisk spool.
- **v4's worker count.** On the SQLite queue fewer workers do better: 2 workers beat 4 and 16 on rate, CPU and memory
  (open campaign 1,335 / 1,221 / 1,082 msg/s at 0.79 / 1.04 / 1.30 ms). Every worker writes the one queue file, and
  more workers spend more CPU waiting for its write lock. The default stays `smtp.ini nodes = 0`; the
  [sizing note](../packages/kernel/haraka/README.md) recommends 2 to 4 for bulk sending on SQLite. The Postgres queue
  (re-run, 16 workers) is the fastest row, 2,266 msg/s open, at 5–6 ms CPU per message with Postgres on the same box.
- **Event export** (`@haraka/bulk-events`, every event type, 120,000 events per 60,000-recipient run): +5.4 % CPU per
  message to an NDJSON file and +5.8 % to an HTTPS webhook at 4 workers, with the same delivered rate; +9.7 % to the
  webhook at 16 workers. The re-run's +12–16 % predates the export CPU changes on main.

## Caveats

- The ISP is one Node process on the load generator; it accepts at most `rate` per site per second, so the shaped rows
  measure compliance and scheduling, not raw speed.
- Delivery is cleartext (the ISP offers no STARTTLS); real providers require TLS, which costs both servers CPU.
- KumoMTA's LocalDisk spool is deprecated but is its only spool that syncs before answering
  ([COMPETITORS.md](../bench/ec2/COMPETITORS.md)); its RocksDB spool would be faster and is not durable there.
- KumoMTA's tsa-daemon panicked when kumod connected before it had loaded its state ("tsa_state missing"); the bench
  starts kumod after the daemon logs that it is ready. Baseline KumoMTA reaction runs before that fix are left out.
- The Postgres rows run Postgres on the server box: its CPU and memory are v4's. A separate database host would move
  them off the MTA.
- The three runs ran on different instance pairs of the same type over 11 hours; KumoMTA's medians moved by up to 4 %
  in rate and 16 % in CPU per message between them, so compare rows within one run first.
- "1M back in the queue" polls from outside every second: KumoMTA's count swings while it re-attempts, and one
  graceful restart reached 1M after 213 s, then fell back (998,742 at the end of the sample). The baseline v4 rows are
  `sqlite3` reading through the 87 GB WAL.
- One instance type, gp3 storage, one source IP. More cores, NVMe or several egress IPs would change the numbers, and
  not equally for both servers.

## Reproduce

```sh
AWS_PROFILE=… AWS_REGION=… BENCH_STEPS=bulk BENCH_LOADGEN_IPS=3 BENCH_BULK_ENV='…' bench/ec2/run.sh
# one bulk.sh run per line, all into the same samples:
#   USE_DIST=1 REPS=3 SERVERS='haraka-v4 kumomta' ROWS='campaign-shaped campaign-open reaction-throttle reaction-suspend'
#   USE_DIST=1 REPS=3 SERVERS=haraka-v4 HARAKA_NODES=4 LABEL=-n4 ROWS='campaign-shaped campaign-open'
#   USE_DIST=1 REPS=3 SERVERS=haraka-v4 HARAKA_NODES=2 LABEL=-n2 ROWS='campaign-shaped campaign-open'
#   USE_DIST=1 REPS=3 SERVERS=haraka-v4-pg ROWS='campaign-shaped campaign-open'
#   USE_DIST=1 REPS=3 SERVERS=haraka-v4 ROWS=campaign-open EVENTS=file LABEL=-events-file
#   USE_DIST=1 REPS=3 SERVERS=haraka-v4 ROWS=campaign-open EVENTS=webhook LABEL=-events-webhook
#   USE_DIST=1 REPS=3 SERVERS=haraka-v4 HARAKA_NODES=4 ROWS=campaign-open EVENTS=file LABEL=-n4-events-file
#   USE_DIST=1 REPS=1 SERVERS='haraka-v4 haraka-v4-pg kumomta' ROWS=deferred RESTARTS=2
```

Results land in `bench/results/ec2-<run>/bulk/` (`samples.jsonl`, `summary.md`, and per run the ISP's per-second
record). `bench/ec2/bulk.sh local 127.0.0.1 <out>` runs the same on one machine with Docker (`RECIPIENTS` for a
smaller campaign). The three runs used 2 × 457 instance-minutes, about USD 11.70 with storage.
