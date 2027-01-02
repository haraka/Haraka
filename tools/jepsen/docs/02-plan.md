# 02 Test plan: Jepsen-style consistency and fault injection for Haraka v4

Companion to `01-what-exists.md` (what the system is and promises) and `03-first-runs.md` (what the prototype found).
Method follows Jepsen's published analyses and the "Call Me Maybe" series: record a history of timestamped operations
with `ok` / `fail` / `info` outcomes while a nemesis injects faults, then check the history against stated invariants.
The harness is `tools/jepsen` in this repo; nothing here copies Jepsen source.

## 1 Vocabulary

- **Operation**: an `invoke` and one completion. `ok` = definitely took effect, `fail` = definitely did not, `info` = unknown
  (the connection died after the last request byte). Unknown outcomes are the reason a checker needs sets and not equality.
- **Acknowledged**: the client received the success reply (SMTP `250` after the end of DATA, IMAP tagged `OK`, JMAP method response).
- **Nemesis**: the fault injector. **Heal**: all faults removed, every process running, then a settle period.
- **Final read**: after heal, a full read of every mailbox through a path that does not share the state that failed.

## 2 Invariants

"Shape" refers to `01-what-exists.md` section 1 (A one process, B workers on a host, C Postgres+S3 cluster, D C plus a shared queue).
"Solver" says whether the check needs a linearizability or serializability search. Most do not.

### 2.1 SMTP intake and local delivery

| ID  | Invariant                                                                                                                                                                                                                 | Check                                                    | Shapes  | Solver |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------- | ------ |
| S1  | A `250` after DATA means the message reaches the mailbox (or, for remote mail, is delivered or bounced). No acknowledged message is lost after kill -9, SIGSTOP, restart storms, a node dying, or (later) power loss.     | set check: acknowledged minus final read = empty         | A B C D | no     |
| S2  | Duplicates appear only inside a documented window (a crash between the mailbox commit and the queue completion). Count them per kill. If Haraka adds a delivery key, the bound becomes zero and the check becomes strict. | `duplicated`, rate per fault; `--strict-duplicates`      | A B C D | no     |
| S3  | Nothing unexpected: every message read was attempted; a message the server refused with a final reply (5xx, or 4xx after DATA) is never delivered.                                                                        | `unexpected`, `rejectedButPresent`                       | all     | no     |
| S4  | Body integrity: bytes read equal bytes sent (hash in `X-Jepsen-Sum`). Large messages, spooled messages (`spool_after`) and BDAT/CHUNKING included.                                                                        | `corrupted`                                              | all     | no     |
| S5  | Unknown outcomes resolve to present or absent, never to a garbled message. Count both.                                                                                                                                    | `recovered`                                              | all     | no     |
| S6  | Liveness: within `T` after heal, every acknowledged message is readable, and the queue shows no ready, leased or deferred local item. `T` = 60 s local; a lease length plus a scan interval in a cluster.                 | recovery time, queue stats via `/api/v1/queue`           | all     | no     |
| S7  | `direct_local = true`: the `250` implies the store commit; a kill at any point gives zero duplicates and zero losses. The fallback to the queue after a store error never double-delivers.                                | as S1 and S2 with the store process killed during commit | A B     | no     |
| S8  | Refusal before accept: a full mailbox, a disabled mailbox and a Sieve `reject` answer synchronously (`552`/`550`) and nothing is stored.                                                                                  | rejected set absent from reads                           | A B C   | no     |

### 2.2 Outbound queue

| ID  | Invariant                                                                                                                                                                                                                                    | Check                                                                                | Solver |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------ |
| Q1  | Every accepted outbound message ends as delivered to the sink at least once, or bounced with one DSN.                                                                                                                                        | sink log against the accepted set                                                    | no     |
| Q2  | Exactly-once is not promised. Duplicates at the sink must be explained: the sink acknowledged and then closed, or a kill/partition fell between the remote `250` and the completion. Unexplained duplicates are violations.                  | join the sink log with nemesis windows; the sink writes "acked then dropped" markers | no     |
| Q3  | No stuck lease: after any node dies, its leased items are ready again within `lease` (10 min default for outbound, 5 min for local delivery; shorten in the test config), or at once for a same-host process that died (holder `pid@start`). | queue stats `leased = 0` after `lease + scan`; measure the delay                     | no     |
| Q4  | A permanent failure (5xx at the sink) yields one DSN in the sender's mailbox, not zero and not two. A temporary failure follows the retry schedule, never earlier.                                                                           | DSN count by original Message-ID; attempt timestamps from the sink                   | no     |
| Q5  | Partitioned queue (`nodes > 0`, file queue): an item whose worker keeps crashing waits; other workers do not take it. Measure; it is documented.                                                                                             | stuck-time histogram                                                                 | no     |
| Q6  | Shared Postgres queue, two hosts, clocks skewed by `d`: duplicates and early retries as a function of `d` against the lease length.                                                                                                          | sweep `d` = 0, 1 s, 30 s, 5 min                                                      | no     |

### 2.3 IMAP

| ID  | Invariant                                                                                                                                                                                     | Check                                                                                                                        | Solver           |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| M1  | In one UIDVALIDITY, UIDs strictly increase in listing order, are never reused, and one UID names one message for ever, expunged or not.                                                       | across all reads, a UID maps to at most one Message-ID; a listing is strictly increasing                                     | no               |
| M2  | UIDVALIDITY never changes for a mailbox that was not recreated, across restarts and failovers.                                                                                                | `uidValidityChanged` (done)                                                                                                  | no               |
| M3  | UIDNEXT never decreases and exceeds every UID seen.                                                                                                                                           | done                                                                                                                         | no               |
| M4  | HIGHESTMODSEQ never decreases; a message's MODSEQ never decreases; every flag change, expunge and append raises HIGHESTMODSEQ above any value a client saw before it.                         | monotonic reads per session and across sessions; a write acknowledged at `t` is followed by HIGHESTMODSEQ larger than before | no               |
| M5  | Flags: an acknowledged `+FLAGS` from any session survives concurrent `+FLAGS` of other flags (add-only commutes). An acknowledged `-FLAGS` is not undone unless a later add was acknowledged. | per message, a set of flags with acknowledged add/remove; compare with reads                                                 | no (set algebra) |
| M6  | Expunge: after an acknowledged `UID EXPUNGE`/`MOVE`, the message never appears in that mailbox again (no resurrection) and other sessions see EXPUNGE or VANISHED.                            | read after ack must not contain; `QRESYNC` VANISHED list                                                                     | no               |
| M7  | Sync equivalence: a client that follows `CONDSTORE`/`QRESYNC` (`FETCH CHANGEDSINCE`, `VANISHED`) from any earlier modseq converges to the same mailbox as a full read.                        | differential: incremental vs full, many start points                                                                         | no               |
| M8  | MOVE is atomic: at every JMAP `Email/get`, a moved message has `mailboxIds` containing the source or the destination, never neither and (after ack) not both.                                 | JMAP reads, because IMAP cannot read two mailboxes at one instant                                                            | no               |
| M9  | `\Recent` is claimed once per message across workers and nodes.                                                                                                                               | two sessions select at once: each message `\Recent` in at most one                                                           | no               |
| M10 | Session view: EXISTS/EXPUNGE/FETCH untagged responses in one session reproduce the mailbox exactly (apply them to a local model; compare with a fresh SELECT).                                | model replay                                                                                                                 | no               |

### 2.4 JMAP

| ID  | Invariant                                                                                                                                                                                                                | Check                                                   | Solver                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- | ----------------------------------- |
| J1  | State strings: equal state means equal data; a committed write changes the state of its type. Spurious changes are reported, not failures.                                                                               | poll `Email/get` state and ids in a loop beside writers | no                                  |
| J2  | `/changes` consistency: applying `Email/changes` from any state to a cached copy equals a fresh `Email/query`+`get`. `cannotCalculateChanges` is allowed and counted. Created, updated and destroyed lists are disjoint. | differential                                            | no                                  |
| J3  | `Email/set` is not idempotent across requests: a retry after an `info` outcome can create a second message (no idempotency key in JMAP). Count; the checker marks them as expected duplicates of the `info` kind.        | set check with `info` class                             | no                                  |
| J4  | Push: a client on an EventSource that stays connected sees a StateChange for every committed change, or a gap it can detect by polling state.                                                                            | state poll vs events                                    | no                                  |
| J5  | Per-object register behavior: one email's keywords and mailbox membership under concurrent `Email/set` from several sessions (`ifInState`). `ifInState` failures are `stateMismatch`, never a silent overwrite.          | per-key history of reads and writes                     | **yes for a strict check**; see 3.3 |

### 2.5 Timers and schedulers

| ID  | Invariant                                                                                                                                                                                                                                                                    | Check                                                                                                                   | Solver |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------ |
| T1  | Snooze wakes each message once, at or after `until`, into the return mailbox, unread, with no copy left in Snoozed and no leftover record. A kill between the MOVE and the REPLACE in `wake()` leaves the message in the target (allowed) but never twice and never nowhere. | N messages snoozed with random `until`; after the run each is in one place; earliest observed wake is `>= until - skew` | no     |
| T2  | Two or more processes (and later two hosts) waking the same message at the same moment produce one copy.                                                                                                                                                                     | run with `nodes = 4` and a partitioned store; wake 1 000 messages due at one instant                                    | no     |
| T3  | Delayed send (`HOLDUNTIL`) delivers once, not before the time.                                                                                                                                                                                                               | sink timestamps                                                                                                         | no     |
| T4  | Maintenance jobs (blob GC, sweep, retention) run at most once per interval per install, at least once per two intervals while a process lives. A job killed mid-run leaves no half-deleted blobs: `verify` is clean and no referenced blob is missing.                       | job run records in KV, `store verify`, `store orphans`                                                                  | no     |
| T5  | GC never removes a blob a concurrent append is about to reference.                                                                                                                                                                                                           | writers at full speed while GC runs with a short grace                                                                  | no     |

### 2.6 Quota, store consistency, durability

| ID  | Invariant                                                                                                                       | Check                                                                          | Solver |
| --- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------ |
| Z1  | After any crash, `GETQUOTA` messages and storage equal the recomputed sums over live messages.                                  | `haraka store verify` (`quota-counters`) plus a client-side recount            | no     |
| Z2  | Enforcement: concurrent appends near the limit do not exceed it by more than the documented slack.                              | N writers against a small limit                                                | no     |
| Z3  | `store verify` is clean after every recovery: UID/MODSEQ counters, change log, blobs referenced exist, no `uidvalidity-reused`. | run after each restart                                                         | no     |
| D1  | Power loss with default settings loses no acknowledged message. Needs a real or emulated power cut.                             | set check after `sysrq b` (Azure) or a block device that drops unsynced writes | no     |
| D2  | With `fsync = false` the loss window is what the guide says ("the last seconds"). Measure it; report the largest loss.          | acknowledged-at times of the lost messages                                     | no     |
| D3  | After power loss every SQLite file passes `integrity_check`; recovery time is bounded.                                          | `verify`, startup time                                                         | no     |
| D4  | Blob pack: after power loss each index entry points to intact bytes; a torn segment tail is discarded.                          | `verify`, hash each message                                                    | no     |

### 2.7 Clocks

| ID  | Invariant                                                                                                                                                                                                                                    | Check                                                                                       |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| C1  | Clock jump forward or back (1 s, 1 h, 1 day) on one process or host: no mass redelivery from lease expiry, no snooze or hold released early by more than the jump, UIDVALIDITY never repeats, no session or token accepted after revocation. | run T1, T3, Q3, Q6 under a skew nemesis; count the early and double events against the jump |
| C2  | A certificate that expires "in the future" of a skewed host is still served; renewal does not storm.                                                                                                                                         | ACME against a local CA (pebble, a separate Go project) or a self-made responder            |

### 2.8 Backup

| ID  | Invariant                                                                                                                                                                                                                                                         | Check                               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| B1  | `haraka backup` while writers run, then `restore` into an empty root: every message acknowledged before the backup began is present, `store verify` is clean, IMAP counters are consistent (new UIDVALIDITYs as documented), the pack index matches its segments. | writers ack log vs restored mailbox |

### 2.9 Cluster behavior (shapes C and D)

| ID  | Invariant                                                                                                                                                                                                  | Check                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| K1  | A node killed with mail in its file queue: in shape C the mail waits until the node returns (documented by omission); in shape D another node delivers it within `lease`. Report time to delivery.         | sink and mailbox times                              |
| K2  | Read after write across nodes: an APPEND or delivery acknowledged on node A is visible on node B within a bound. Measure the staleness distribution through the balancer.                                  | writer on A, poller on B                            |
| K3  | Partition a node from Postgres: it answers `4xx` (or drops the connection before the end of DATA), never `250`. Partition it from S3: same.                                                                | S1 over the partition                               |
| K4  | Postgres failover. Asynchronous replication: quantify the documented loss. Synchronous strict: zero acknowledged loss, duplicates bounded by Q2.                                                           | S1 across a primary kill with each replication mode |
| K5  | Split brain: two primaries (a partition between Patroni members) must not both acknowledge mail into diverging state. Only the DB layer can cause it; the test confirms the documented config prevents it. | S1 and M1 after heal                                |
| K6  | Rolling restart (`upgrading.md`): restarting nodes one at a time with traffic loses and duplicates nothing; an older node refuses after the migration.                                                     | S1 plus the refusal message                         |

## 3 Checkers

### 3.1 Done in the prototype

- Set check over one mailbox (`checker-mail.ts`): `attempted`, `acknowledged`, `indeterminate`, `rejected`, `read`, then `lost`, `recovered`, `unexpected`, `duplicated`, `corrupted`, `rejectedButPresent`.
- Read-consistency over many reads: `vanished`, `uidChanged`, `uidValidityChanged`, `counterRegressions`, `uidOrderViolations`.
- Each lost message carries the last nemesis step before its acknowledgement and the gap, so a cluster of losses points at a fault.

### 3.2 To add, all linear time

1. **Queue / sink checker**: join the accepted set, the sink log (message id, recipient, time, "acked-then-dropped" flag) and nemesis windows. Output: delivered once, delivered more than once (explained / unexplained), missing, bounced once, bounced twice.
2. **UID ledger** (M1): a map UID to Message-ID kept across every read and every FETCH response, including those inside a window with expunges.
3. **Flags set algebra** (M5) and **expunge no-resurrection** (M6).
4. **Sync equivalence** (M7, J2): replay the incremental protocol from every earlier snapshot and compare with the final full read.
5. **Session guarantees** per client: monotonic reads of HIGHESTMODSEQ and of JMAP state, read-your-writes after an acknowledged write in the same session, writes-follow-reads. These are the cheap relatives of linearizability.
6. **Timer checker** (T1 to T3): earliest and latest observed effect against the scheduled time.

### 3.3 What needs a linearizability or transactional solver, and whether to skip it

- **J5** (single-email register under concurrent `Email/set`) and a full "IMAP mailbox as a linearizable set" are the only places a Knossos/Porcupine-class search applies. Mail stores are mostly append plus commutative flag changes, so set algebra catches nearly everything a solver would. **Skip the solver for now.** Revisit only if J5's cheap form (`ifInState` never silently overwrites; each read returns a value some write produced) finds a bug that needs the exact ordering to explain.
- A list-append or Elle-style cycle checker fits transactional stores. Haraka exposes none. Skip.
- UID and MODSEQ allocation is a counter: checked as "strictly monotonic and never reused", which is the linearizable-counter property without a search.

### 3.4 History recorder

Exists: `history.ts`, JSONL, one object per line with `index`, `time` (ms since start), `process`, `type`, `f`, `value`, `error`, `invoke`. Add: a wall-clock `t0` in `result.json` and a per-node `clock offset` sample (from an NTP-style probe) so multi-node timelines can be lined up. Histories are kept for every run, valid or not.

## 4 Nemeses

Local means one machine, child processes only, no root. Azure means later, real VMs.

| Nemesis                            | Local (now)                                                                                                                                                                                                                                                                                                                                                                                                                                            | Azure (later)                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| kill -9                            | done: SIGKILL to the process group; per-process kill of a worker or store process is the next step (pids from `supervisor`'s workers and `store-sqlite` children; `ps`-free: read them from `/proc` on Linux, `pgrep -P` on macOS)                                                                                                                                                                                                                     | `ssh node kill -9` of a unit                                                                                                                                                                                                                                                                                                                                                     |
| Pause                              | done: SIGSTOP / SIGCONT of the group or of one process (a paused store process while the server lives is the interesting case)                                                                                                                                                                                                                                                                                                                         | same                                                                                                                                                                                                                                                                                                                                                                             |
| Restart storm                      | done (`storm`): kill, restart at once, kill after 150-1500 ms, 3-6 times                                                                                                                                                                                                                                                                                                                                                                               | same, plus `systemctl restart` loops                                                                                                                                                                                                                                                                                                                                             |
| Partition / delay / loss           | A **TCP proxy** written in TypeScript (`node:net`) between each client and the server and between Haraka and Postgres, S3, the sink and DNS: modes pass, drop (black hole), reset, delay N ms, throttle, cut after K bytes, half-close. Each haraka process gets its own proxied endpoints, so "node 2 cannot reach Postgres" is one proxy flag                                                                                                        | `iptables` DROP/REJECT per peer, one-way and two-way; `tc netem` delay, loss, reorder, duplicate; bridge and majorities-ring partitions                                                                                                                                                                                                                                          |
| Clock jump / skew                  | **JS-level** only: a preload (`node --import skew.ts`) that wraps `Date.now`, `new Date()` and `performance.timeOrigin`, offset set by a file or signal. Catches every lease, timer, `holdUntil` and snooze computation done in JS; misses SQLite `datetime('now')`, file mtimes and OpenSSL's certificate clock. libfaketime: not installed; on macOS `DYLD_INSERT_LIBRARIES` with SIP and hardened Node binaries is unreliable, so do not plan on it | real: stop `chronyd`/`systemd-timesyncd`, `date -s`, or `chronyc makestep`; later restore. Azure VMs sync to the host clock (`/dev/ptp_hyperv`); disable that refclock too                                                                                                                                                                                                       |
| Disk full                          | a small disk image: `hdiutil create -size 64m -fs APFS` (macOS) or a tmpfs `mount -t tmpfs -o size=64m` (Linux, root); the install's `data/` on it. Without root on macOS, `hdiutil` works as the user                                                                                                                                                                                                                                                 | a second data disk of 1 GiB; `fallocate` to fill                                                                                                                                                                                                                                                                                                                                 |
| Disk errors / power loss           | not possible locally. macOS has no dm-flakey. Document: kill -9 cannot lose data sitting in the page cache, so `fsync = false` looks safe locally                                                                                                                                                                                                                                                                                                      | `echo b > /proc/sysrq-trigger` (immediate reboot, unsynced guest page cache lost); `echo c` for a kernel crash; `az vm restart` with no shutdown; device-mapper `dm-flakey` (drop writes) or `dm-log-writes` plus replay to emulate a cut at every flush; a FUSE "lose unsynced writes" filesystem such as LazyFS (check its licence before use); data-disk detach while mounted |
| DNS slow/failed                    | the repo's fake DNS server `conformance/outbound/dns-server.ts`, with latency, SERVFAIL, timeouts, NXDOMAIN flips                                                                                                                                                                                                                                                                                                                                      | `iptables` on port 53, a black-hole resolver                                                                                                                                                                                                                                                                                                                                     |
| Resource exhaustion                | `ulimit -n 64` for the child (fd exhaustion), memory via `--max-old-space-size=64`, CPU starvation with `nice`/`taskpolicy`, slow disk by putting `data/` on a throttled image                                                                                                                                                                                                                                                                         | cgroup limits (`systemd-run -p MemoryMax=`), `stress-ng`                                                                                                                                                                                                                                                                                                                         |
| Connection floods                  | N idle connections and slow-loris on SMTP/IMAP through the proxy; half-open                                                                                                                                                                                                                                                                                                                                                                            | same, from a second client VM                                                                                                                                                                                                                                                                                                                                                    |
| VM power off, disk detach          | n/a                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `az vm restart`, `az vm stop` (graceful), `az vm deallocate`; hard: sysrq. Detach: `az vm disk detach`                                                                                                                                                                                                                                                                           |
| Process-level faults inside Haraka | exists in `conformance/server/crash.ts` (plugins that throw, hang, reject)                                                                                                                                                                                                                                                                                                                                                                             | none                                                                                                                                                                                                                                                                                                                                                                             |

The TCP proxy is the main new piece of local infrastructure (about 150 lines). It makes partition tests reproducible on a laptop and identical in structure to the Azure ones.

## 5 Workloads

| Workload              | Clients                                                                                                                                                                                                                                                              | Notes                                                          |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| SMTP producers        | N workers, unique `Message-ID` and body hash (done); variations: pipelining and several messages per connection, BDAT, STARTTLS, large messages over `spool_after`, several recipients (one local, one remote), `NOTIFY=SUCCESS`, a burst at the instant of the kill | done for the simple case                                       |
| SMTP to several nodes | producers choose a node at random, or go through a TCP balancer with health checks                                                                                                                                                                                   | shape C/D                                                      |
| IMAP readers          | periodic `UID FETCH 1:*` and `STATUS`; a QRESYNC follower; an IDLE client that applies untagged responses to a model                                                                                                                                                 | reader exists                                                  |
| IMAP writers          | APPEND with a known id, `+FLAGS`/`-FLAGS` of distinct flags from several sessions, `UID MOVE` between two mailboxes, `UID EXPUNGE`, `COPY`                                                                                                                           | phase 2                                                        |
| JMAP                  | `Email/query`+`get` state pollers, `Email/changes` followers, `Email/set` keywords/move/destroy with and without `ifInState`, `Email/import`, EventSource client                                                                                                     | phase 2                                                        |
| Snooze                | `Email/set {snoozed: {until}}` on N messages with `until` spread over the run, the waker under kill                                                                                                                                                                  | phase 3                                                        |
| Outbound to a sink    | messages to `x@sink.test` through outbound with `relay.host` set to our sink (as `conformance/e2e/suite.test.ts` does with `outbound.ini [relay]`); sink modes: accept, 4xx, 5xx, delay, ack-then-drop, drop-before-ack                                              | reuse or extend `conformance/outbound/sink.ts` (MIT repo code) |
| Quota                 | writers against a tiny quota, readers of `GETQUOTA`                                                                                                                                                                                                                  | phase 3                                                        |
| Backup                | writers plus a periodic `haraka backup` and a restore into a scratch root                                                                                                                                                                                            | phase 4                                                        |

Seeds: the seed fixes payloads, sizes, the nemesis schedule and worker choices. It does not fix interleaving; a failing run is reproduced by re-running with the same seed many times and by keeping `history.jsonl`.

## 6 Run modes

### 6.1 Local (now)

One machine, child processes. Shape A and B today. Shape C and D locally with a Postgres container (`postgres:17`, Docker is available here) and the repo's S3 mock (`adobe/s3mock`, used by `haraka/test/cluster.test.ts`), several haraka processes on loopback with their own proxied endpoints. This covers everything in section 2 except power loss, disk errors, real network behavior and clock effects outside JS.

Budget: a 60 s run takes 70 s; four producers generate about 55 messages a second on this Mac (12 cores, M-series).

### 6.2 Azure (later)

**What we assume** (please correct): `AZURE_ACCESS_KEY` is a **storage account key**. That key can read and write Blob, File, Queue and Table data in one storage account. It cannot create VMs, networks or disks. Creating VMs needs another credential: an Entra ID service principal (tenant id, client id, client secret or certificate, subscription id) with Contributor on one resource group, or a person's `az login`.

So the plan uses the key for **artifacts only**: each run's `history.jsonl`, `result.json`, `timeline.svg`, server logs uploaded to a Blob container with the Shared Key signing scheme (about 60 lines on `node:crypto`, no SDK), or `az storage blob upload-batch --account-key`. Everything else needs the second credential or a one-time manual setup.

**Layout, minimal first run** (4 VMs, one resource group, one VNet, one subnet, accelerated networking, Ubuntu 24.04):

| VM           | Size (assumed)                  | Runs                                                                                 |
| ------------ | ------------------------------- | ------------------------------------------------------------------------------------ |
| `ctl`        | Standard_D2s_v5 (2 vCPU, 8 GiB) | harness, producers, readers, sink MTA, fake DNS, artifacts upload, SSH to the others |
| `hk1`, `hk2` | Standard_D2s_v5                 | haraka from a tarball of this checkout (`npm ci`, Node 24.22), shape C or D          |
| `db`         | Standard_D2s_v5                 | Postgres 17 and MinIO (S3 API) on separate data disks                                |

Full run (shape D with a failover): `ctl`, three haraka VMs, Postgres primary and synchronous standby (Patroni or plain streaming replication with `synchronous_standby_names`), MinIO, 7 VMs. Add a one-disk-per-VM layout with host caching `None` (Azure's `ReadWrite` host cache can itself lose acknowledged writes).

**Needs from the person provisioning**: see section 6.3.

**Cost** (estimate from memory of public pay-as-you-go prices, about 0.10 USD an hour for a D2s_v5 in a US region; check the Azure calculator): minimal run 4 VMs x 3 h = about 1.2 USD plus a few cents of disk. Full cluster 7 VMs x 8 h = about 5.6 USD. A 24 h soak on 7 VMs is about 17 USD. Delete the resource group after every session. Do not use spot VMs: an eviction is an uncontrolled nemesis.

**Control**: the harness on `ctl` runs nemeses over `ssh` (the system `ssh` binary, ControlMaster, key auth, passwordless sudo on the nodes). No agent on the nodes. Time: chrony on every node against the Azure host clock; the harness samples each node's offset before and after a run and records it.

**Minimal first Azure run**: shape D with `hk1`, `hk2`, `db`; workload SMTP producers through a round-robin list of both nodes; nemesis `kill9` of one haraka then a partition of one haraka from `db` with iptables; checks S1, S2, S6, K1, K3. Acceptance: the run finishes and uploads artifacts; the lost count is a number, not an error.

### 6.3 Questions for whoever provisions Azure

1. What is `AZURE_ACCESS_KEY`: a storage account key, a service principal secret, or something else? Which storage account and container may we write to? Are there retention or size limits?
2. Can we get a second credential that can create and delete VMs, disks, NICs and NSGs in one resource group? Which subscription, region, and vCPU quota (family `Dsv5`, spot excluded)?
3. Who deletes the resource group, and is there a budget alert or a hard cap?
4. Allowed VM sizes and Linux image; is nested or bare-metal needed (no)? Is `sysrq` writable in the image? Can we have passwordless sudo?
5. Public IPs: may the VMs have one each (SSH from the harness host) or must they sit behind a bastion or a VPN (Tailscale is used on this Mac)?
6. Outbound port 25 from Azure is blocked on most subscription types. The sink runs inside the VNet so we do not need it, but say so if we are wrong. Inbound 25 in the VNet is fine.
7. S3: OK to run MinIO on a VM, or is a managed S3-compatible service wanted? Azure Blob is not S3 API compatible, so Haraka's `blob-s3` cannot use it directly.
8. Postgres: plain VM install, or Azure Database for PostgreSQL Flexible Server (zone-redundant HA has its own failover; we can trigger it but not partition it with iptables)? The plan assumes VM installs so faults are ours to inject.
9. Time source: is it acceptable to stop chrony and step the clock on test VMs?
10. May we upload Haraka build tarballs through the same storage account, or should they come from GitHub releases?
11. Is a stored history with message bodies a privacy concern? Bodies are random base64; no real mail is used.

## 7 Reporting

- **Per run**: `history.jsonl` (kept for every run), `result.json` (options, seed, checker result, verify output, startup times, recovery time, node clock offsets), `timeline.svg`, server logs. The prototype writes all of these except clock offsets.
- **Timeline**: one row per process, ticks colored by outcome, fault bands behind, lost messages in red (done). Add: queue depth line (from `/api/v1/queue`), IMAP UIDNEXT line, and per-node rows for clusters.
- **Index page** (`report.html`): one table of runs (test, seed, duration, verdict, counts, recovery time) that links each run's timeline and history; generated from the `result.json` files, no server.
- **Reproducibility**: the seed and all options are in `result.json`; `npm run jepsen:local -- ... --seed N` repeats the same payloads and faults. The first failing seed of a soak is the one to bisect.
- **CI**: a nightly job running `smtp-kill9` for 5 minutes on three seeds and failing on exit code 1, with `.work/jepsen` uploaded as an artifact. Not added yet; it needs Matt's decision.

## 8 Roadmap

Effort is in working days for one person who knows the repo.

**Phase 0, done**: harness skeleton, `smtp-kill9` (shape A: file or SQLite queue, `direct_local`, kill9, pause, storm), set and counter checks, unit tests, first runs.

**Phase 1, local, cheap and high value (about 5 days)**

1. Harden `smtp-kill9`: kill one worker or one store process, not the group (`nodes = 2`, `[processes] count = 2`); several messages per connection; STARTTLS; a kill at a chosen point using log lines as triggers (after `queued`, after `stored in INBOX`); sample `haraka store verify` after every restart; recount quota.
2. Outbound sink test (Q1 to Q4): sink with ack-then-drop and 4xx/5xx modes, queue kill, explained-duplicate join. Reuse `conformance/outbound/sink.ts`.
3. IMAP writers and the UID ledger (M1, M4 to M7, M9, M10).
4. The TCP proxy and a client-side fault test: cut the SMTP connection after K bytes of DATA; verify info outcomes.
5. Decide with Matt what to do about S2 (duplicates), see `03-first-runs.md`.

**Phase 2, local cluster (about 5 days)**: Postgres and S3 mock containers, two or three haraka processes on loopback, per-node proxies to Postgres and S3. Shapes C and D. K1 to K3, K6, T1 and T2 on Postgres (two processes waking the same message), T4 and T5 (GC against writers), Q6 with the JS clock skew preload.

**Phase 3, JMAP and timers (about 4 days)**: J1 to J4, snooze, delayed send, quota, backup round trip (B1).

**Phase 4, Azure (about 5 days plus provisioning)**: provisioning script (az CLI, Bicep or Terraform; an unpublished file under `tools/jepsen/azure/`), artifact upload, ssh nemeses, iptables and `tc` partitions, sysrq power cut, disk faults, a Postgres failover (K4, K5), D1 to D4, real clock steps. First run as in 6.2.

**Phase 5, soak**: 24 h mixed nemesis on shape D with a weekly schedule, histories kept for 30 days.

Order of value: Phase 1 items 1 and 2 first (they exercise the promises customers rely on), then 5 (the duplicate decision affects every later check), then Phase 2.

## 9 Risks and limits of this method

- A kill -9 of a process leaves the page cache intact. It cannot show a missing fsync. Only Phase 4's power cut can. The local runs prove crash consistency of the process, not of the disk.
- `info` operations make the checker conservative: a message acknowledged late is still counted as acknowledged only if the reply arrived. A producer that is killed with the server is not a problem; the harness itself is never killed.
- Settle time hides slow recovery: a message that arrives after `--settle` is reported lost. Recovery times are reported so the bound can be judged.
- Ports are picked at random below the ephemeral range and checked free. Two runs starting in the same instant can still pick the same port; start them a few seconds apart.
