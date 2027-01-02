# 03 First runs of the prototype (`smtp-kill9`)

Date 2027-01-02, macOS arm64 (12 cores), Node v24.22.1, checkout `w-jepsen-plan`. Server: one `haraka` process
(`nodes = 0`), SQLite store, pack blobs, file queue unless stated, default fsync. Four SMTP producers, one IMAP reader.
Every run below exited `0`. Artifacts are under `.work/jepsen/<run>/` in the worktree (git-ignored).

## Result in one paragraph

No acknowledged message was lost in any run: 5 runs, 40 kill -9 of the server's process group, 6 SIGSTOP pauses,
about 13 000 acknowledged messages. UIDVALIDITY never changed, UIDNEXT and HIGHESTMODSEQ never went down, no UID was
reused or changed, every body matched its hash, `haraka store verify` was clean after each run. **One behavior
needs a decision: with the queue path, a kill -9 within about 30 ms after a `250` duplicates the message in the
mailbox.** 8 duplicates in 33 kills (file and SQLite queues). `direct_local` gave 0 in 7 kills.

## Commands and output

### Required first run

```sh
npm run jepsen:local -- --test smtp-kill9 --seed 1 --duration 60s
```

```
nemesis plan: 2.7s kill9, 10.0s kill9, 16.7s kill9, 21.8s kill9, 30.6s kill9, 38.8s kill9, 47.0s kill9, 52.6s kill9, 58.4s kill9
...
verdict: valid-with-duplicates
  attempted 3651, acknowledged 3327, indeterminate 23, rejected 301, read 3340
  recovered after an unknown outcome (11): j1-w3-297, j1-w2-347, j1-w1-486, j1-w3-493, j1-w1-610, j1-w2-623, j1-w4-750, j1-w3-821, ...
  duplicated (2): j1-w4-301 x2, j1-w3-616 x2
store verify: ok 1 accounts: OK
recovery: 194 ms after the last fault
artifacts: .work/jepsen/run-seed1
exit=0
```

The same command with `--duration 20s --settle 30s` (first ever run, before any tuning):

```
verdict: valid-with-duplicates
  attempted 1256, acknowledged 1149, indeterminate 3, rejected 104, read 1152
  recovered after an unknown outcome (2): j1-w1-294, j1-w2-296
  duplicated (1): j1-w4-293 x2
store verify: ok 1 accounts: OK
recovery: 117 ms after the last fault
artifacts: .work/jepsen/try1
exit=0
```

### Mixed faults: kill, pause, restart storm

```sh
npm run jepsen:local -- --test smtp-kill9 --seed 2 --duration 60s --nemesis mixed
```

```
nemesis plan: 2.8s kill9, 7.1s pause, 13.8s storm, 21.3s kill9, 29.5s storm, 38.2s kill9, 46.5s storm, 54.9s pause
...
verdict: valid-with-duplicates
  attempted 2744, acknowledged 2402, indeterminate 48, rejected 294, read 2432
  recovered after an unknown outcome (26): j2-w2-26, j2-w1-27, j2-w3-159, j2-w4-166, j2-w1-160, j2-w2-171, j2-w1-171, j2-w3-171, ...
  duplicated (4): j2-w4-178 x2, j2-w3-445 x2, j2-w3-532 x2, j2-w4-555 x2
store verify: ok 1 accounts: OK
recovery: 157 ms after the last fault
artifacts: .work/jepsen/run-seed2-mixed
exit=0
```

### `direct_local = true`

```sh
npm run jepsen:local -- --test smtp-kill9 --seed 3 --duration 45s --direct-local
```

```
verdict: valid
  attempted 3909, acknowledged 3577, indeterminate 12, rejected 320, read 3577
store verify: ok 1 accounts: OK
recovery: 198 ms after the last fault
artifacts: .work/jepsen/run-direct
exit=0
```

### SQLite queue with mixed faults

```sh
npm run jepsen:local -- --test smtp-kill9 --seed 4 --duration 45s --queue sqlite --nemesis mixed
```

```
verdict: valid-with-duplicates
  attempted 1747, acknowledged 1529, indeterminate 22, rejected 196, read 1534
  recovered after an unknown outcome (3): j4-w4-30, j4-w2-407, j4-w4-399
  duplicated (2): j4-w3-53 x2, j4-w4-260 x2
store verify: ok 1 accounts: OK
recovery: 111 ms after the last fault
artifacts: .work/jepsen/run-sqlite
exit=0
```

### SIGSTOP pauses only

```sh
npm run jepsen:local -- --test smtp-kill9 --seed 5 --duration 45s --nemesis pause
```

```
verdict: valid
  attempted 1792, acknowledged 1792, indeterminate 0, rejected 0, read 1792
store verify: ok 1 accounts: OK
recovery: 111 ms after the last fault
artifacts: .work/jepsen/run-pause
exit=0
```

Pauses of 0.5 to 6 s did not fail any send: the producers' 15 s reply timeout is longer than the longest pause.

### Summary table

| Run                               | Kills | Pauses | Acknowledged | Unknown (`info`) | Lost | Duplicated | `store verify` | Restart to ready |
| --------------------------------- | ----- | ------ | ------------ | ---------------- | ---- | ---------- | -------------- | ---------------- |
| seed 1, 60 s, file queue          | 9     | 0      | 3 327        | 23 (11 present)  | 0    | 2          | ok             | 0.7-0.9 s        |
| seed 2, 60 s, mixed               | 17    | 2      | 2 402        | 48 (26 present)  | 0    | 4          | ok             | 0.7-0.8 s        |
| seed 3, 45 s, `direct_local`      | 7     | 0      | 3 577        | 12 (0 present)   | 0    | 0          | ok             | 0.7-1.0 s        |
| seed 4, 45 s, SQLite queue, mixed | 7     | 0      | 1 529        | 22 (3 present)   | 0    | 2          | ok             | 0.7-0.8 s        |
| seed 5, 45 s, pauses              | 0     | 6      | 1 792        | 0                | 0    | 0          | ok             | n/a              |

Refusals (`fail`) are producers connecting while the server is down (`ECONNREFUSED`) or a reset by the kill. None was a
server reply, so no `4xx`/`5xx` was observed at any point.

## Finding 1: duplicate delivery after kill -9 (at-least-once, not documented as such for this path)

Not data loss. Decision needed (section "For Matt" below). Reproduce (timing dependent; expect 1 to 4 duplicates per 60 s):

```sh
npm run jepsen:local -- --test smtp-kill9 --seed 1 --duration 60s
# look at result.json: "duplicated", then history.jsonl and install/server.log
```

Every one of the 8 duplicates was a message acknowledged shortly before a kill (16 to 30 ms before for six of them, 301
and 494 ms for two that fell in restart storms). History excerpt from the 20 s run (`.work/jepsen/try1`), message `j1-w4-293`:

```
{"index":2389,"time":17475.636,"process":"w4","type":"invoke","f":"send","value":{"id":"j1-w4-293","size":2223}}
{"index":2395,"time":17509.010,"process":"w4","type":"ok","f":"send","value":{"id":"j1-w4-293","reply":"250 2.0.0 Message Queued (C1463573-275B-48E3-A1F3-F2312943D598.1)"}}
{"index":2399,"time":17527.827,"process":"nemesis","type":"invoke","f":"kill9","value":{"pid":15058}}      <- 19 ms after the 250
{"index":2405,"time":17540.352,"process":"nemesis","type":"ok","f":"kill9"}
{"index":2502,"time":19949.940,"process":"nemesis","type":"invoke","f":"start"}
{"index":2531,"time":20665.884,"process":"nemesis","type":"ok","f":"start","value":{"pid":15132,"ms":716}}
final read: message j1-w4-293 at UID 1134 and UID 1136
```

Server log (`install/server.log`), queue id `C1463573-275B-48E3-A1F3-F2312943D598.1`:

```
[INFO]   [...743F.1.1] [queue] queued class=local domain=jep.test rcpts=1 size=2828          (before the kill)
[NOTICE] [...D598.1]   [smtp]  message mid=<j1-w4-293@jepsen.test> ... queued               (before the kill)
--- start 4 2027-01-02T15:15:34.742Z
[INFO]   [...D598.1]   [deliver] stored in INBOX uid 1136                                    (after the restart)
[INFO]   [...D598.1.1] [queue] attempt 1: delivered rcpts=1
[INFO]   [...D598.1.1] [queue] removed: no recipient left
```

UID 1134 was committed by the first attempt: the store has it, its log line did not survive the kill. The queue item
was still there at restart, so the deliver worker ran it again and stored UID 1136.

Cause (read in code and docs, consistent with the log): local delivery commits to the store, then completes the queue
item. The two writes have no shared key, so a kill between them redelivers. `packages/kernel/suite/src/deliver/worker.ts`
`attempt()`: `queue.defer` or `queue.complete` after the store append; no idempotency key anywhere in `deliver/`.
With about 55 messages a second, several messages are inside this window at any instant, so a kill lands in it about a
quarter of the time. `direct_local` has no second write, and showed none.

Documentation: `QueueStore`'s contract says "no loss and no duplicates across crashes". The local delivery README says
"at-least-once" only for the deferral branch case. The Durability guide promises no loss.

Options (Matt decides): (a) document at-least-once for local delivery and keep it; (b) make the store append idempotent
on (queue item id, recipient): a unique key written in the same commit as the message, checked by `appendRaw`; then
`--strict-duplicates` becomes the default here; (c) recommend `direct_local` (no queue step) and state the queue path's window.

## Limits of these runs

- kill -9 does not lose page-cache data, so the runs cannot test `fsync`. Power loss needs the Azure phase.
- One process, one host. Shapes B, C, D are not covered yet.
- Unknown outcomes (`info`): about half were delivered. All are accounted as `recovered` or absent; no garbled message.
- The recovery times (110-200 ms after the last fault) measure how fast acknowledged mail was visible, with the server
  already restarted; the time includes the delivery worker catching up.
- The harness found no bug in itself while running, but its only proof of detecting loss is the unit test with a
  planted loss. An end-to-end planted-loss run (a server that acknowledges and then deletes) is on the Phase 1 list.

## Self-test of the checker

`tools/jepsen/test/checker-mail.test.ts` builds histories by hand: a clean one passes (`valid`), one with an
acknowledged message missing from the final read fails (`invalid`, `lost: [m2]`, with the preceding fault named), an
unknown outcome that is absent passes, one that is present is `recovered`, and so on for each violation (unexpected,
rejected-but-present, corrupted, duplicates with and without `--strict-duplicates`, vanished, UID changed, UIDVALIDITY
changed, counters going down, UIDs out of order, no final read). `test/duration-summary.test.ts` checks the printed
summary of a broken run. Run: `npm run test:file -- 'tools/jepsen/test/*.test.ts'`.
