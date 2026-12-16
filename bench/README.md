# bench/

Benchmarks for Haraka v4 against the pinned Haraka v3.4.2 (`bench/v3/package.json`), and v4's own budgets
(research 05 §8.3, 08 §10 M4). Results go to `bench/results/<timestamp>/` (git-ignored); the current numbers are in
[docs/BENCHMARKS.md](../docs/BENCHMARKS.md).

## Set up

```sh
npm ci
npm run bench:setup          # Haraka v3.4.2 into bench/v3/node_modules, v3 instances in bench/v3/work/
node bench/v4-setup.ts       # v4 instances with the same plugin sets in .work/bench-v4/
```

The v3 checkout at ~/Dev/Haraka is not used: v3 comes from npm, pinned.

## Whole suite: `node bench/suite.ts`

```sh
node bench/suite.ts [--reps 5] [--areas smtp,outbound,mailbox,imap,imaptest] [--only <smtp scenarios>]
  [--warmup 2] [--duration 10] [--outbound-messages 2000] [--mailbox-seconds 10]
  [--imap-messages 100000] [--imap-data .work/imap-100k] [--imaptest-secs 300] [--out bench/results]
```

- Repetitions are the outer loop; inside one, v3 and v4 alternate which goes first. Each area's runs therefore
  spread over the whole suite, so drifting machine load hits both targets.
- Writes `summary.md` (median and min–max per area, scenario, metric and target), `summary.json`, `samples.json`
  (every run, written as the suite goes) and `machine.json` (CPU, Node, load average, the busiest processes and the
  running Docker containers, at start and end).
- About 45 minutes with the defaults on an M4 Pro. The first IMAP run builds the 100k mailbox (~7 min, 2.7 GB under
  `--imap-data`); later runs reuse it.

| area | what | targets |
| --- | --- | --- |
| `smtp` | every scenario of `scenarios.json` (05 §8.4): msg/s, server CPU ms/msg, p99, RSS per idle connection | v3, v4 |
| `outbound` | 2000 queued 4 KB messages drained to a sink process (`outbound/run.ts`) | v3 (disk queue, no fsync), v4 FS queue, v4 memory queue |
| `mailbox` | SMTP → FS queue → deliver → store-sqlite + blob-pack, 1 and 8 accounts (`mailbox/run.ts`) | v4 |
| `imap` | `conformance/imap/perf.ts` on a 100k mailbox, sqlite + FTS5: per-command wall/CPU/longest block, idle session memory, the 08 §10 M4 budgets | v4 |
| `imaptest` | `dovecot/imaptest` stress, 10 clients, against `conformance/imap/server.ts` (sqlite + FTS5) | v4 |

## Parts

- `node bench/v4-run.ts [--only a,b] [--duration 10] [--baseline result.json]` — the SMTP scenarios once per target,
  with the 05 §8.4 verdict (fails on a v4/v3 ratio below 1.0).
- `node bench/outbound/run.ts [--messages 2000] [--size 4096] [--concurrency 10] [--queue fs|memory] [--only v3|v4]
  [--shaping] [--events [--event-sink file|webhook]] [--workers n [--mode drain|relay]]`; `--shaping` runs v4 with
  traffic shaping on (shipped rules, no lower limit), `--events` with delivery event export on (`haraka/bulk-events`,
  every type, to an NDJSON file or a webhook in the sink's process; CPU counts until the sink has every event), each
  for an A/B of its cost. `--workers n` runs v4 as `smtp.ini nodes = n` does: n processes on one partitioned FS queue,
  `drain` (each enqueues its share, then all deliver) or `relay` (enqueue while delivering), CPU summed over them. The machine's
  load moves CPU per message by tens of percent: compare interleaved runs.
- `node bench/mailbox/run.ts [--accounts 1] [--duration 10] [--conns 50] [--size 4096] [--store-processes 2]
  [--deliver-concurrency n] [--queue-fsync false] [--nodes n] [--port 24700]` — one JSON line: SMTP msg/s, delivered msg/s, CPU ms per delivered
  message (server and its store processes), drain time.
- `node bench/smtpgen/cli.ts port=24525 conns=50 msgs=100 size=2048 duration=10 procs=4 [pipe=1] [rcpts=8]` — the
  load generator on its own.
- `node bench/queue/million.ts [--items 1000000] [--domains 1000] [--per-message 100] [--leases 1000]` — fills
  `haraka/queue-sqlite` with deferred items, then a fresh process reports its RSS and the latency of `ready`, `lease`,
  `complete`, `enqueue`, `list`, `retryNow` and `stats`, against the budgets of plans/bulk-outbound.md §8.2 (RSS
  beyond the loaded modules < 150 MB, `lease` p99 < 10 ms, `ready` p99 < 20 ms).
- `node bench/queue/inject.ts [--processes 1] [--messages 20000] [--concurrency 64] [--fsync true]` — injection into
  one `haraka/queue-sqlite` file from several processes, as the workers of `smtp.ini nodes` do: messages per second
  and CPU ms per message over every process, enqueues that failed, and the peak size of the shared WAL.
- `npm run bench:micro`, `npm run bench:kernel`, `npm run bench:smtp`, `npm run bench:store` — micro and component
  benchmarks.

## EC2 (bench/ec2/)

`AWS_PROFILE=… AWS_REGION=… bench/ec2/run.sh [-- suite args]` starts two instances (server and load generator,
`BENCH_INSTANCE_TYPE`, default c7i.4xlarge, one AZ, cluster placement group, gp3 data volume), copies the tree, runs
`bench/suite.ts` on the server with the load from the other box (`--loadgen`), then `bench/ec2/compare.sh` (Haraka v3
and v4 against Postfix, KumoMTA, Stalwart and Dovecot; bench/ec2/COMPETITORS.md), and fetches the results into
`bench/results/ec2-<run>/`. Everything it creates is tagged `Project=haraka-v4-bench` and deleted on exit (also on an
error or Ctrl-C); the instances also terminate themselves after `BENCH_MAX_MINUTES` (420). `BENCH_STEPS=suite` or
`compare` runs one part. No credentials or account ids live in the repo: the profile and region come from the
environment.

`BENCH_STEPS=bulk BENCH_LOADGEN_IPS=3 BENCH_BULK_ENV='…'` runs `bench/ec2/bulk.sh` instead: Haraka v4 against KumoMTA
for bulk sending (HTTP injection, per-site shaping, a provider's 421 throttling, a million deferred messages). The
load generator gets three extra addresses for the simulated ISP's sites (`bench/bulk/isp.ts`: MX hosts on port 25 and
a DNS server); `bench/bulk/profile.ts` writes both servers' limits. Method and results:
[docs/BENCHMARKS-BULK.md](../docs/BENCHMARKS-BULK.md). `bench/ec2/bulk.sh local 127.0.0.1 <out>` runs it on one
machine with Docker (`PORT_BASE`, `RECIPIENTS` for small dry runs).

`bench/ec2/pair.sh` keeps one pair up for an A/B or a bisection across many commits (`up`, then `prep`, `step`,
`probe`, and `down` at the end; usage at the top of the script). `prep A=<sha> B=<sha>` builds each commit once in its own
`/tmp/pair-<name>` worktree. The load generator runs the load and the sink from tree `A` (`LOADGEN_TREE`) for every
commit, so only the server side changes. `step` runs compare.sh rows with the trees interleaved in each repetition.
`probe` (bench/ec2/pair-probe.sh) takes `--cpu-prof` or `--heap-prof` profiles of every server process under a row's
load, idle and peak memory, or an idle worker's heap snapshot.

## Ports

v3 instances listen on 24525–24528, v4 instances on 24500–24503, the mailbox bench on 24700, the IMAP perf server on
24600 (`bench/lib/ports.ts`). Everything else binds port 0. The fixed ports stay below 32768, the start of Linux's
ephemeral port range: inside it a load generator's source port can take a server's port and the bind fails with
`EADDRINUSE`. A `compare.sh local` run picks its `PORT_BASE` by hand; keep it below 32768 too.

## Reading the numbers

- On macOS, Node's `fsync` is `F_FULLFSYNC` (libuv): about 4 ms, serialised across the whole device (~290/s for
  the machine, shared with every other process). Anything that fsyncs each message (the v4 FS queue, blob-pack, the
  store's WAL) is bound by that here; v3's queue does not fsync. Linux numbers (bench/ec2) do not have this limit.
- CPU ms per message comes from the server's own samples (`perfstats` plugin, once a second) or from `ps`; it is the
  figure least affected by other load on the machine.
