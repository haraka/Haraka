# Competitor servers for the EC2 comparison

Black-box configurations of Stalwart, KumoMTA, Postfix and Dovecot for the like-for-like rows against Haraka v3/v4.
Each runs alone on the server instance (Ubuntu 24.04, x86_64, 16 vCPU), in Docker with `--network host`.

## Runner contract

Every `bench/ec2/<server>/run.sh` (shared code in `common.sh`), also `haraka-v3` and `haraka-v4`:

| command | effect |
| --- | --- |
| `run.sh start <datadir>` | starts container `haraka-bench-<server>`, data under `<datadir>`, waits for its ports, prints one JSON line such as `{"server":"postfix","smtp":2525}` |
| `run.sh stop` | removes the container (the data stays) |
| `run.sh pid` | host PID of the main server process (`stalwart`, `kumod`, Postfix `master`, Dovecot `dovecot`) |
| `run.sh pids` | every host PID in the container; Postfix and Dovecot do their work in child processes, so sum CPU/RSS over these |
| `run.sh hold` / `release` | relays only: queue mail without delivering it, then deliver everything (outbound drain row) |

| env | default | meaning |
| --- | --- | --- |
| `SINK_HOST`, `SINK_PORT` | required for relays | the sink; `SINK_HOST` must be an IP address (no DNS anywhere) |
| `OUTBOUND_CONCURRENCY` | 50 | parallel deliveries to the sink, the same for every relay (50 is Stalwart's default) |
| `BIND` | `0.0.0.0` | listen address |
| `TLS_CERT`, `TLS_KEY` | `bench/ec2/tls/cert.pem`, `key.pem` | STARTTLS certificate; copied into `<datadir>/tls` with mode 0644 |
| `PORT_BASE` | unset | local tests: ports become `PORT_BASE` + 25 (SMTP), 24 (LMTP), 43 (IMAP), 80 (HTTP/JMAP), 81 (admin) |
| `NAME_PREFIX` | `haraka-bench` | container name prefix |
| `HARAKA_NODES` | `cpus` | Haraka v3/v4 `smtp.ini nodes` (every row) |
| `STORE_PROCESSES` | 2 | Haraka v4 mailbox and IMAP rows: store-sqlite store processes (and FTS5 shards via `[search] processes=0`) |
| `DIRECT_LOCAL` | `0` | Haraka v4 mailbox rows: `1` writes `deliver.ini [main] direct_local = true` (store commit, synced when `store.ini fsync` is on, before the 250; no queue file) |
| `SEARCH` | `fts5` | Haraka v4 mailbox rows: `store.ini search` (`none`: a diagnostic without full-text indexing) |
| `USE_DIST` | `0` | Haraka v4: `1` stages compiled `dist/*.js` into `DIST_DIR` (default `$REPO/.work/dist-tree`) via `npm run build` + `tools/dist-stage.ts` and runs `packages/kernel/haraka/dist/cli.js` without runtime `.ts` stripping; `DIST_REBUILD=1` forces re-staging |
| `MODE` | `relay` | Stalwart only: `relay` or `mailbox` |

Ports: SMTP 2525, LMTP 2424, IMAP 1143, HTTP/JMAP 8080 (Stalwart admin API too), KumoMTA admin HTTP 8081. All
containers run with `--ulimit nofile=65536:65536`. `wait_port` cannot tell servers apart: stop one before starting the
next.

The certificate must be X.509 v3 (`openssl req -x509 ... -addext subjectAltName=...` with OpenSSL; LibreSSL's
default v1 certificate is refused by KumoMTA's rustls with `UnsupportedCertVersion`).

## Rows

| row | Stalwart | KumoMTA | Postfix | Dovecot |
| --- | --- | --- | --- | --- |
| SMTP in → spool → relay to sink | `MODE=relay` | yes | yes | — |
| outbound drain (`hold`, fill over SMTP, `release`) | yes | yes | yes | — |
| SMTP in → mailbox, 1 and 8 accounts | `MODE=mailbox` | — | — | via LMTP only |
| IMAP (LOGIN, imaptest) | `MODE=mailbox` | — | — | yes |
| JMAP | `MODE=mailbox`, `http://<host>:8080/jmap` | — | — | — |
| 100k-message mailbox load | LMTP 2424, SMTP, IMAP APPEND, JMAP | — | — | LMTP 2424 or `doveadm import` |

Accounts: `user0`…`user7` @example.com, password `bench-password-1234`. Stalwart logins need the full address
(`user0@example.com`); Dovecot accepts both forms (`auth_username_format = %{user | username | lower}`).

## Durability before 250

Observed with strace on the local smoke test (OrbStack, arm64): fsync-class calls per accepted message, and whether
they come before the `250` reply.

| server | setting | syncs per message | before 250 |
| --- | --- | --- | --- |
| Postfix | none (built in) | 1 `fsync` (cleanup's queue file) | yes |
| KumoMTA, `SPOOL_KIND=LocalDisk` (default here) | `define_spool { flush = true }` | 2 `fdatasync` (data, meta) | yes |
| KumoMTA, `SPOOL_KIND=RocksDB` | `flush = true` | 0: WAL `write()` without sync | **no** |
| Stalwart (RocksDB data store) | none documented | 0: WAL `write()`, no `O_DSYNC` | **no**, relay and mailbox |
| Dovecot LMTP delivery | `mail_fsync = optimized` | 1 `fsync` + 2 `fdatasync` | yes |
| Haraka v4 | `queue.ini` and `store.ini` `fsync = true` (defaults) | the FS queue syncs before 250; store syncs commits | yes |
| Haraka v4, `haraka-v4-nofsync` | `queue.ini` and `store.ini` `fsync = false` (docs/guide, Durability) | none | **no**: like for like with v3 and Stalwart |
| Haraka v3.4.2 | none: its queue cannot fsync | none | **no** |

Stalwart cannot be configured black-box to sync before 250: its docs describe no durability setting, and its RocksDB WAL
is written without sync. This favours Stalwart against every syncing server. Repeat the check on EC2 (strace on the
host, during a short load):

```sh
sudo strace -f -c -e trace=fsync,fdatasync,sync_file_range -p "$(bench/ec2/<server>/run.sh pids | paste -sd,)"
```

## Stalwart

- Image `stalwartlabs/stalwart:v1.2.2@sha256:7e81ee9912eb3b45eee2e5b75c3c85b316162fdb88257c22a891506d19e4ffa2`;
  configured with `stalwartlabs/cli:2.0.1@sha256:4380a49b2bcd46094b8e2aa022d9ed94dc36b9dee004d74e9fb94d0668d7360b`.
- Licence AGPL-3.0 (enterprise features under a separate licence; none used).
- Configuration is a plan of API objects (`plan.ndjson`, `plan-mailbox.ndjson`, `plan-init.ndjson`). `start` follows
  [declarative deployments](https://stalw.art/docs/configuration/declarative-deployments/): writes `config.json`
  (RocksDB in `<datadir>/data`), applies the plan in recovery mode, starts normally, applies it again (the first normal
  start creates two inbound throttles and a queue quota, which the second pass removes) and reloads settings. About
  40 s on first start.
- Threads: `TOKIO_WORKER_THREADS` unset, one per CPU; RocksDB `poolWorkers` unset, one per core; block cache sized
  from memory ([environment variables](https://stalw.art/docs/configuration/environment-variables/),
  [data store tuning](https://stalw.art/docs/performance/data-store/)).

| setting | value | why / doc |
| --- | --- | --- |
| `NetworkListener` | smtp 2525, imap 1143, http 8080, lmtp 2424; STARTTLS on smtp and imap | replaces the default listeners ([listeners](https://stalw.art/docs/server/listener/)) |
| `MtaRoute` `sink` | `Relay`, `host=$SINK_HOST`, `port=$SINK_PORT`, `allowInvalidCerts` | [routing](https://stalw.art/docs/mta/outbound/routing/) |
| `MtaOutboundStrategy.route` | local domains → `local`, else `sink` | smart-host recipe in [strategies](https://stalw.art/docs/mta/outbound/strategy/); no MX lookup |
| `MtaStageRcpt.allowRelaying` | `true` | relay mode: example.com is not local ([RCPT stage](https://stalw.art/docs/mta/inbound/rcpt/)) |
| `MtaStageAuth.require` | `false` | default requires AUTH on every port except 25 ([MtaStageAuth](https://stalw.art/docs/ref/object/mta-stage-auth/)) |
| `MtaStageMail.isSenderAllowed` | `true` | drops the `spam-block` lookup |
| `MtaStageData.maxMessages` | 100000 | default 10 messages per session; the bench sends 100 ([MtaStageData](https://stalw.art/docs/ref/object/mta-stage-data/)) |
| `MtaStageData.enableSpamFilter`, `SpamSettings.enable` | `false` | filters off ([spam filter](https://stalw.art/docs/spamfilter/)) |
| `MtaStageData.addReceivedHeader` | `true` | default only on port 25; the others add one |
| `SenderAuth` (SPF, DKIM, ARC, DMARC, iprev) | `disable` | filters off; defaults already skip ports ≠ 25 ([SenderAuth](https://stalw.art/docs/ref/object/sender-auth/)) |
| `MtaInboundThrottle`, `MtaOutboundThrottle`, `MtaQueueQuota` | none | no rate limits ([inbound](https://stalw.art/docs/mta/inbound/rate-limit/), [outbound](https://stalw.art/docs/mta/outbound/rate-limit/)) |
| `MtaVirtualQueue remote.threadsPerNode` | `$OUTBOUND_CONCURRENCY` | [mail throughput](https://stalw.art/docs/performance/mail-throughput/) |
| `Imap` | `allowPlainTextAuth`, `maxConcurrentConnections=4096`, `rateLimit` 1000000/s | defaults: no LOGIN without TLS, 16 sessions per account, 2000 commands/min ([connection limits](https://stalw.art/docs/performance/connections/)) |
| `Jmap.maxConcurrentRequests`, `maxConcurrentUploads` | 256 | default 4 per account |
| `Http.rateLimit*`, `Security.*BanRate` | 1000000/s (the maximum) | no throttling or auto-ban of the load generator ([auto-ban](https://stalw.art/docs/server/auto-ban/)) |
| `Domain` example.com, `Account` user0..7 | mailbox mode | `bench.test` is the default domain in relay mode |
| `STALWART_PUBLIC_URL` | `PUBLIC_URL` or `http://<bind>:8080` | JMAP session `apiUrl` |

Caveats:

- No sync before 250 (above).
- Defaults treat any port other than 25 as submission; the plan overrides the ones that matter (AUTH, Received).
- Mailbox mode keeps full-text indexing on (`Search.indexEmail`, default), like v4's FTS5 store.
- Passwords use the default `argon2id`.
- Multi-recipient messages are relayed in one transaction (checked at the sink).
- The server downloads its WebUI from GitHub at start; the spam rules are unused.
- `STALWART_RECOVERY_ADMIN` (`admin:bench-admin-1234`) stays set and is a full-access credential: bench only.
- Logs at `info` to the container output.
- Outbound drain: `hold`/`release` run the `PauseMtaQueue`/`ResumeMtaQueue` actions
  ([queue management](https://stalw.art/docs/mta/outbound/queue/management/)).

Other docs read: [Docker](https://stalw.art/docs/install/platform/docker/),
[bootstrap mode](https://stalw.art/docs/configuration/bootstrap-mode/), [CLI](https://stalw.art/docs/management/cli/),
[plan format](https://stalw.art/docs/management/cli/plan-format/),
[actions](https://stalw.art/docs/management/tasks-actions/actions/), [performance](https://stalw.art/docs/performance/),
[CPU](https://stalw.art/docs/performance/cpu/), [RocksDB](https://stalw.art/docs/storage/backends/rocksdb/), and
the `stalw.art/docs/ref/object/*` pages of the objects above.

## KumoMTA

- Image `ghcr.io/kumocorp/kumomta:2026.09.29-b90d8bc1@sha256:44b4b1da88c506630ac2fa6a064db60b2afe23fca862a52823223045564a839c`.
- Licence Apache-2.0.
- Policy `kumomta/init.lua`, mounted as `/opt/kumomta/etc/policy/init.lua`
  ([Docker install](https://docs.kumomta.com/userguide/installation/docker/)). Spool in `<datadir>/spool`.
- Threads: the `smtpsrv`, `readyq`, `qmaint` and `spoolin` pools keep their defaults, computed from the available
  parallelism and logged at startup ([set_smtpsrv_threads](https://docs.kumomta.com/reference/kumo/set_smtpsrv_threads/)).

| setting | value | why / doc |
| --- | --- | --- |
| `start_esmtp_listener` | `relay_hosts` all, `max_messages_per_connection=1000000`, `max_recipients_per_message=1000`, `max_message_size=100MB`, cert/key | [listener](https://docs.kumomta.com/reference/kumo/start_esmtp_listener/) |
| `deferred_spool` | `false` | `true` keeps mail only in memory ([deferred_spool](https://docs.kumomta.com/reference/kumo/start_esmtp_listener/deferred_spool/)) |
| `define_spool` | `kind=$SPOOL_KIND` (LocalDisk), `flush=true`, `min_free_space=$MIN_FREE_SPACE` (10%) | [spool](https://docs.kumomta.com/userguide/configuration/spool/), [flush](https://docs.kumomta.com/reference/kumo/define_spool/flush/), [kind](https://docs.kumomta.com/reference/kumo/define_spool/kind/) |
| `rocks_params.increase_parallelism` | CPU count (RocksDB variant) | [rocks_params](https://docs.kumomta.com/reference/kumo/define_spool/rocks_params/) |
| `smtp_server_rcpt_to` | rejects recipients outside example.com | [event](https://docs.kumomta.com/reference/events/smtp_server_rcpt_to/) |
| `routing_domain` | `[$SINK_HOST]` | [relay to a smart host](https://docs.kumomta.com/faq/relay_to_smarthost/); an IP literal needs no MX lookup |
| `make_egress_path` | `smtp_port=$SINK_PORT`, `connection_limit=$OUTBOUND_CONCURRENCY`, `enable_tls=OpportunisticInsecure`, `prohibited_hosts={}` | [egress path](https://docs.kumomta.com/reference/kumo/make_egress_path/); the default `prohibited_hosts` refuses loopback sinks |
| `kumo.dns.set_mta_sts_enabled` | `false` | no MTA-STS lookups ([enable_mta_sts](https://docs.kumomta.com/reference/kumo/make_egress_path/enable_mta_sts/)) |
| `start_http_listener` | 8081, default `trusted_hosts` (localhost) | `kcli` for `hold`/`release` |

Caveats:

- `LocalDisk` is deprecated ([kind](https://docs.kumomta.com/reference/kumo/define_spool/kind/)) but is the only
  spool that syncs before 250. The recommended `RocksDB` spool (`SPOOL_KIND=RocksDB`) does not sync even with
  `flush=true`; run it as a second, non-durable KumoMTA row.
- One delivery per recipient: 3 messages × 2 recipients arrived at the sink as 6 transactions. Penalises KumoMTA in
  multi-recipient outbound scenarios.
- No delivery logs (no `configure_local_logs`), unlike Postfix and Stalwart, which log every message.
- All mail goes to one ready queue; the [performance testing](https://docs.kumomta.com/userguide/performance/testing/)
  page notes such fan-in measures peak throughput, not queue management.
- Adds `Received` and `X-KumoRef` headers by default
  ([trace_headers](https://docs.kumomta.com/reference/kumo/start_esmtp_listener/trace_headers/)).
- Refuses mail when the spool disk has less than 10% free (the local test used `MIN_FREE_SPACE=1%`).
- Outbound drain: `hold` is `kcli suspend --everything`; `release` cancels the suspensions and runs
  `kcli rebind --everything --always-flush` ([suspend](https://docs.kumomta.com/reference/kcli/suspend/),
  [flush a queue](https://docs.kumomta.com/faq/flush_queue/)).
- Linux sysctl tuning ([Linux tuning](https://docs.kumomta.com/userguide/performance/linuxtuning/)) is host-wide and
  belongs to the EC2 setup for all servers alike.

## Postfix

- Ubuntu 24.04 package `postfix 3.8.6-1ubuntu0.1` (noble-updates) on
  `ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b`; `postfix/Dockerfile`, image
  `haraka-bench-postfix:3.8.6-1ubuntu0.1`, built by `run.sh start` when missing.
- Licence IPL-1.0 or EPL-2.0.
- `main.cf` holds the static settings; `entrypoint.sh` sets the environment-dependent ones with `postconf` and runs
  `postfix start-fg`. Queue in `<datadir>/spool`.
- Processes: one `smtpd` per connection (up to `SMTPD_PROCESSES`, default 6000, for the 5000-session idle scenario);
  `smtp` delivery processes up to `default_process_limit` = max(100, `OUTBOUND_CONCURRENCY`).

| setting | value | why / doc |
| --- | --- | --- |
| `mynetworks` | everything | relay from the load generator; also exempts it from the anvil per-client limits |
| `smtpd_recipient_restrictions` | `check_recipient_access inline:{ example.com=OK }, reject` | accept only example.com |
| `relayhost` | `[$SINK_HOST]:$SINK_PORT` | brackets: no MX lookup ([postconf](https://www.postfix.org/postconf.5.html)) |
| `smtp_dns_support_level` | `disabled` | no DNS |
| `smtpd_peername_lookup` | `no` | "increases the maximal inbound delivery rate" ([postconf](https://www.postfix.org/postconf.5.html#smtpd_peername_lookup)) |
| `in_flow_delay` | `0` | default 1 s pauses intake when arrivals outpace deliveries ([TUNING_README](https://www.postfix.org/TUNING_README.html)) |
| `smtpd_error_sleep_time` | `0` | [TUNING_README](https://www.postfix.org/TUNING_README.html) |
| `default_destination_concurrency_limit` | `$OUTBOUND_CONCURRENCY` | default 20 |
| `smtpd` `maxproc` (master.cf) | `$SMTPD_PROCESSES` | [TUNING_README](https://www.postfix.org/TUNING_README.html), process limits |
| `chroot` | `n` for all services | chroot files are not set up in a container ([master.5](https://www.postfix.org/master.5.html)) |
| `smtpd_tls_security_level`, `smtp_tls_security_level` | `may` | optional STARTTLS both ways |
| `message_size_limit`, `smtpd_recipient_limit` | 100 MB, 1000 | above the bench's 5 MB and 8 recipients |
| `maillog_file` | `/dev/stdout` | logging in a container ([MAILLOG_README](https://www.postfix.org/MAILLOG_README.html), [LINUX_README](https://www.postfix.org/LINUX_README.html)) |
| local delivery, aliases | off | relay only |

Caveats:

- Process per connection: the idle-5000 row costs 5000 `smtpd` processes; sample with `run.sh pids`.
- `in_flow_delay = 0` removes Postfix's own back-pressure.
- The durability statement above is observed, not taken from docs: the pages read do not describe the fsync.
- Outbound drain: `hold` sets `defer_transports = smtp`; `release` clears it and runs `postqueue -f`
  ([postconf](https://www.postfix.org/postconf.5.html#defer_transports)).
- The local smoke test's sink was Postfix's `smtp-sink` from the same image
  ([smtp-sink](https://www.postfix.org/smtp-sink.1.html)).

## Dovecot

- Image `dovecot/dovecot:2.4.5@sha256:6b9904b24238f93539a54e409a0b93afe19fe03775844102a17b45a79e2d4ff5` (rootless,
  runs as `vmail`).
- Licence MIT and LGPL-2.1 (Dovecot CE).
- Drop-ins: `dovecot/bench.conf` (rendered into `<datadir>`) and `dovecot/auth.conf` (replaces the image's static
  passdb) in `/etc/dovecot/conf.d` ([Docker](https://doc.dovecot.org/2.4.5/installation/docker.html)). Mail in
  `<datadir>/vmail`, image default format: maildir with `mailbox_list_layout = index`.
- Image defaults kept: full-text search (`fts_flatcurve`, `fts_autoindex = yes`, like v4's FTS5 store), `mail_log`
  plugin, IMAP Sieve, `imap_hibernate_timeout = 5s`.

| setting | value | why / doc |
| --- | --- | --- |
| `listen`, `protocols` | `$BIND`, `imap lmtp` | submission, sieve and the HTTP listeners off |
| `service imap-login` | `restart_request_count = unlimited`, `process_min_avail = %{system:cpu_count}`, `vsz_limit = 1G` | High-Performance Mode ([login processes](https://doc.dovecot.org/2.4.5/core/config/login_processes.html)) |
| `service imap` `process_limit` | 6000 | one process per session; default 100 ([service](https://doc.dovecot.org/2.4.5/core/config/service.html)) |
| `service lmtp` | plain listener on 2424 | loading ([LMTP](https://doc.dovecot.org/2.4.5/core/config/delivery/lmtp.html)) |
| `mail_fsync` | `optimized` (default, explicit) | [settings](https://doc.dovecot.org/2.4.5/core/summaries/settings.html) |
| `maildir_copy_with_hardlinks`, `maildir_stat_dirs = no`, `maildir_very_dirty_syncs` | maildir optimizations | [maildir](https://doc.dovecot.org/2.4.5/core/config/mailbox_formats/maildir.html) |
| `passdb passwd-file` | `users`, ARGON2ID hashes | [passwd-file](https://doc.dovecot.org/2.4.5/core/config/auth/databases/passwd_file.html), [schemes](https://doc.dovecot.org/2.4.5/core/config/auth/schemes.html); same hash family as Stalwart |
| `auth_cache_size`, `auth_cache_verify_password_with_worker` | 10M, yes | [caching](https://doc.dovecot.org/2.4.5/core/config/auth/caching.html) |
| `auth_allow_cleartext` | yes | the bench logs in without TLS from another host |

Loading a 100k mailbox:

- LMTP on 2424, one recipient per transaction (Python's `smtplib.LMTP` cannot read per-recipient replies).
- Faster: put a Maildir (`cur/`, `new/`, `tmp/`) in `<datadir>/import/<name>`, make it writable (`chmod -R a+rwX`;
  Dovecot writes its index into the source), then
  `docker exec haraka-bench-dovecot doveadm import -u user0 maildir:/import/<name> "" all`
  ([doveadm-import](https://doc.dovecot.org/2.4.5/core/man/doveadm-import.1.html)).

Caveats: process per IMAP session (hibernated when idle in IDLE); FTS indexing on delivery and import.

## Comparison method (`compare.sh`)

`bench/ec2/run.sh` runs `bench/ec2/compare.sh <loadgen-ip> <server-ip> /data/results` on the server box from the tree
root. It writes `compare/samples.jsonl` (one object per run: `server`, `row`, `rep`, `metrics`, `error` when the run
failed), `compare/summary.md` (median and min–max per server, row and metric, with bench/suite.ts's summariser) and
`compare/raw/<rep>-<server>-<row>/` (generator JSON, sink stats, imaptest output, the server's last log lines).

- One server at a time, each run on a fresh server and data directory. Repetitions outermost (`REPS`, 5); the server
  order rotates by one each repetition.
- Load: `bench/smtpgen/cli.ts` on the load generator over ssh, the same generator and messages for every server.
- Sink: `bench/ec2/sink.ts` in a Node container on the load generator, port 2600: the v4-engine SMTP sink with
  PIPELINING and no STARTTLS (every relay therefore delivers in cleartext), counting messages; its control port 2601
  answers `{count, reset, first, last}` and `POST /reset`.
- CPU: the server container's cgroup `cpu.stat usage_usec`, before and after; it includes every process of the server,
  also exited ones (Postfix `smtpd`, Dovecot `imap`). Memory: the cgroup's `anon` bytes sampled every 0.5 s, the peak
  (page cache excluded, shared pages counted once).
- Haraka v3 and v4 run from the tree in `node:24.22.1-bookworm-slim` (pinned), so they are measured the same way as the
  other containers. With `USE_DIST=1`, v4 builds and stages a compiled `dist/*.js` copy (zero `.ts` files, matching the
  production Docker image) once under `DIST_DIR` (`$REPO/.work/dist-tree` by default) while keeping `$REPO` intact for
  `bench/*.ts` helpers (`prefill`, `writeMailboxInstance`, `storedMessages`). `HARAKA_NODES` (default `cpus`) sets
  `smtp.ini nodes` for both in every row. compare.sh `LABEL` is appended to the server name in the samples, and run.sh
  runs compare.sh once per line of `BENCH_COMPARE_ENV`, so one run can measure several v4 settings.

| row | load | metrics |
| --- | --- | --- |
| `relay-2k-c50` | 2 s warm-up, then `conns=50 msgs=100 size=2048 procs=4 duration=10` | `accepted_msgs_per_s`, `tx_p50_ms`, `tx_p99_ms`, `errors`, `delivered_msgs_per_s` (sink count over reset → last delivery), `undelivered`, `cpu_ms_per_msg` (from load start to the last delivery, per accepted message), `peak_anon_mb` |
| `relay-2k-1msg-starttls-c50` | the same with `msgs=1 starttls=1` | the same |
| `outbound-drain` | `hold`, inject `total=20000` messages of 4 KB (`conns=50 procs=4`), `release` | `drain_s` (sink: first → last delivery), `drain_msgs_per_s`, `inject_msgs_per_s`, `cpu_ms_per_msg` (release → last delivery), `peak_anon_mb` |
| `mailbox-1`, `mailbox-8` | 2 s warm-up, then `conns=50 msgs=100 size=4096 procs=4 rcpts=1\|8 duration=10` | as relay, `delivered_msgs_per_s` = stored messages from load start to the last one |
| `imap-stress` | `dovecot/imaptest` (pinned digest) on the load generator: `user=user0@example.com mbox=/tests/default.mbox clients=10 secs=300` | `commands_per_s`, `errors` (bench/suite.ts `parseStress`), `cpu_ms_per_command`, `peak_anon_mb` |

| server | relay rows | outbound-drain | mailbox rows | imap-stress |
| --- | --- | --- | --- | --- |
| haraka-v3 | `bench_relay` plugin (every session relays, as v3's relay ACL 0.0.0.0/0), `tls`, `bench_mx` (`get_mx` → the sink), queue on disk without fsync | `outbound.ini disabled` (see below) | — | — |
| haraka-v4 | `bench_relay` (the same v3 plugin through the legacy stage), `[listener:smtp] tls=starttls`, FS queue `fsync=true`, outbound `[relay]` → the sink, `[tls] mta_sts=false` | queue pre-filled with 20,000 items (bench/outbound/v4.ts's way), then started | bench/mailbox/run.ts `writeMailboxInstance`: 8 accounts, `STORE_PROCESSES` store processes, `search = fts5`, `deliver.ini` default concurrency, `direct_local` off unless `DIRECT_LOCAL=1`, `HARAKA_NODES` workers; counted with `storedMessages` | the `haraka` daemon with `haraka-suite/auth` (accounts bootstrapped from `accounts.json`, scrypt hashes), `store` (store-sqlite, blob-pack, FTS5) and `haraka-suite/imap`, `HARAKA_NODES` workers |
| haraka-v4-nofsync | as haraka-v4 with `queue.ini fsync=false` (NOT durable) | as haraka-v4 | as haraka-v4 with `queue.ini` and `store.ini` `fsync=false` (NOT durable) | — |
| postfix, kumomta | as above | `run.sh hold` / `release` | — | — |
| stalwart | `MODE=relay` | `run.sh hold` / `release` | `MODE=mailbox`; counted by IMAP `STATUS` over 8 sessions opened before the load | `MODE=mailbox` |
| dovecot | — | — | — | yes |

Every relay gets `OUTBOUND_CONCURRENCY=50` connections to the sink (v3 `concurrency_max`, v4 `max_connections` and
`max_per_destination`).

Choices and their reasons:

- Relay acceptance differs in scope: v3 and v4 relay every recipient (the plugin sets `relaying`); the others accept
  only example.com. The generator only sends to example.com.
- v4 has no hold that works with workers: with `smtp.ini nodes > 0`, `http.ini enabled=true` makes every worker after
  the first exit with `EADDRINUSE` on the admin port (no `reusePort` on the HTTP listener), so `POST
  /api/v1/queue/suspend` is unavailable; `outbound.ini enabled=false` is reloaded but delivery continues. Its drain
  therefore starts with a pre-filled queue (messages from `bench/outbound/v4.ts` `MESSAGE`, 4 KB), and
  `inject_msgs_per_s` is absent. The other servers are filled over SMTP while held.
- v3's `outbound.ini disabled=true` takes effect only at start (a reload to `true` is ignored, a reload to `false` is
  honoured): `hold` writes it and restarts the empty server; `release` writes `false`, and delivery starts within a
  few seconds. `drain_s` counts from the first delivery, so the release delay is excluded for every server.
- The v3 `tls` plugin generates `dhparams.pem` with openssl; the Node image has none, so `run.sh` makes one
  (`openssl dhparam -dsaparam`) next to the certificate.
- Mailbox rows: v4 runs as bench/mailbox/run.ts configures it, with `HARAKA_NODES` workers sharing `STORE_PROCESSES`
  store processes and FTS5 indexing (the product default); docs/BENCHMARKS.md lists the settings measured.
  `DIRECT_LOCAL=1` turns on `deliver.ini [main] direct_local` (opt-in): the message goes to the store at end of DATA,
  committed and synced (with `store.ini fsync = true`) before the 250, with no queue file; `start.json` records it.
- `haraka-v4-nofsync` (relay rows, outbound-drain and mailbox rows, in the default `SERVERS` after `haraka-v4`):
  `queue.ini` and `store.ini` `fsync=false` (docs/guide, Durability), non-durable against power loss. It is like for
  like with v3 and Stalwart, which do not sync. summary.md repeats this.
- IMAP: v4 is the `haraka -c` daemon with `haraka-suite/imap`; users `user0..7@example.com` with v4's default scrypt
  password hashes, LOGIN over plain TCP (`auth.ini plaintext_without_tls`, `imap.ini login_requires_tls=false`) as
  for Dovecot and Stalwart.
- Logging: v3 and v4 log at `warn`; Postfix, Stalwart and Dovecot log every message at their defaults; KumoMTA writes
  no delivery logs.
- `imap-100k` (load 100k messages, time SELECT, UID FETCH and SEARCH with a raw client) is not implemented.

- Every generated message has its own Message-ID: Stalwart stores one copy per Message-ID and mailbox.

Runtime with the defaults: about 25 minutes per repetition (the three 300 s imaptest runs are 15 of them), about two
hours for 5 repetitions. `IMAPTEST_SECS`, `REPS`, `SERVERS` and `ROWS` shorten it.

Smoke test on the Mac (OrbStack, `compare.sh local 127.0.0.1 <dir>` with `PORT_BASE=40800 BIND=127.0.0.1`,
`CONNS=2 PROCS=1 DURATION=2 WARMUP=1 DRAIN_MESSAGES=50 IMAPTEST_SECS=5`, short `WORK` path for v4's store sockets):
every row produced metrics, with nothing undelivered, for every server it applies to. These are functional checks; their
numbers mean nothing.

## Clean-room note

Only documentation and the containers were used: stalw.art/docs, docs.kumomta.com, postfix.org (README files and man
pages), doc.dovecot.org 2.4.5, Docker Hub and GHCR tag listings. No source of Stalwart, Postfix or Dovecot was opened.
The image's `/opt/kumomta/sbin/docker-runner.sh` (Apache-2.0, a two-line launcher) was read; no other KumoMTA source.
Behaviour was observed through the containers' own interfaces: `doveconf -n`, `docker image inspect`, the CLI
snapshot of Stalwart's defaults, SMTP/LMTP/IMAP/JMAP sessions and strace.

## Local smoke test

On macOS with OrbStack (arm64), `PORT_BASE=40800 BIND=127.0.0.1 NAME_PREFIX=p-perf-ec2`, sink `smtp-sink` on
127.0.0.1:40899: each relay accepted and relayed plain and STARTTLS messages, refused other domains, and held and
released its queue; Stalwart mailbox mode delivered over SMTP and LMTP and served IMAP (plain and STARTTLS) and JMAP;
Dovecot delivered over LMTP, imported a Maildir and served IMAP. No load was run.
