# tools/jepsen

A Jepsen-style consistency test for Haraka v4, written from scratch for this repo. It applies faults to a real server
while clients work, records every operation with a timestamp and an `ok` / `fail` / `info` result, and checks the
history against what Haraka promises. Clean-room: the design follows the published Jepsen analyses and the "Call Me
Maybe" series, not any Jepsen source. Read [what exists today](./docs/01-what-exists.md), [the plan](./docs/02-plan.md) for more tests, more faults and
several nodes on Azure, and [the first runs](./docs/03-first-runs.md).

It is not published and not part of `npm test`: only the fast unit tests in `test/` run there.

## Run

```sh
npm run jepsen:local -- --test smtp-kill9 --seed 1 --duration 60s
```

| Option                | Default                              | Meaning                                                                                |
| --------------------- | ------------------------------------ | -------------------------------------------------------------------------------------- |
| `--test`              | (required)                           | `smtp-kill9`                                                                           |
| `--seed`              | `1`                                  | Seeds the payloads and the fault schedule. Timing on the machine still varies.         |
| `--duration`          | `60s`                                | How long producers and faults run. `500ms`, `60s`, `2m`, `1h`.                         |
| `--workers`           | `4`                                  | Concurrent SMTP producers.                                                             |
| `--nemesis`           | `kill9`                              | `kill9`, `pause` (SIGSTOP then SIGCONT) or `mixed` (adds restart storms).              |
| `--queue`             | `fs`                                 | `queue.ini store`: `fs` or `sqlite`.                                                   |
| `--direct-local`      | off                                  | `deliver.ini direct_local = true`: the 250 follows the store commit, no queue.         |
| `--settle`            | `60s`                                | After the last fault, how long acknowledged mail may take to appear before it is lost. |
| `--strict-duplicates` | off                                  | A duplicate makes the run invalid. Local delivery is documented as at-least-once.      |
| `--out`               | `.work/jepsen/<test>-seed<n>-<time>` | Where the artifacts go (`.work/` is git-ignored).                                      |
| `--keep-data`         | off                                  | Keep the install's `data/` after a valid run. An invalid run always keeps it.          |

Exit code: `0` valid, `1` invalid, `2` the run itself failed.

## What `smtp-kill9` does

1. Writes a one-user install (`auth`, `store`, `smtp`, `deliver`, `outbound`, `imap` on SQLite and the pack blob
   store) into `<out>/install` and starts `haraka` from this checkout in its own process group.
2. Four producers send mail over SMTP, each message with a unique `Message-ID` and the SHA-256 of its body in
   `X-Jepsen-Sum`. A `250` after the end of DATA is `ok`. A refusal, or a session that ended before the last line of
   DATA went out, is `fail`. A session that ended after that line without a reply is `info`: the server may have
   accepted the message.
3. A reader lists INBOX over IMAP every second (UIDVALIDITY, UIDNEXT, HIGHESTMODSEQ, each UID and Message-ID).
4. The nemesis applies the seeded schedule: `kill -9` of the server's process group, a restart after 0 to 2.5 s,
   `SIGSTOP`/`SIGCONT` pauses, restart storms.
5. After the faults the server is restarted if needed and given `--settle` to deliver. One last read fetches every
   message and verifies each body. `haraka store verify` checks the account's UID, MODSEQ and quota invariants.

The checker (`checker-mail.ts`) reports:

| Result                                                                         | Meaning                                                                  | Verdict                 |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ----------------------- |
| `lost`                                                                         | acknowledged, absent from the final read                                 | invalid                 |
| `unexpected`                                                                   | read, never sent                                                         | invalid                 |
| `rejectedButPresent`                                                           | refused with a reply, yet delivered                                      | invalid                 |
| `corrupted`                                                                    | body does not match its hash                                             | invalid                 |
| `vanished`                                                                     | seen by one read, absent from a later one (the workload deletes nothing) | invalid                 |
| `uidChanged`, `uidValidityChanged`, `counterRegressions`, `uidOrderViolations` | IMAP counters and ordering                                               | invalid                 |
| `recovered`                                                                    | unknown outcome, present                                                 | fine                    |
| `duplicated`                                                                   | present more than once                                                   | `valid-with-duplicates` |

## Artifacts

- `history.jsonl`: one operation per line (`index`, `time` in ms since start, `process`, `type`, `f`, `value`, `error`, `invoke`).
- `result.json`: options, checker result, `store verify` output, startup times, recovery time.
- `timeline.svg`: fault bands behind one row per producer; lost messages in red.
- `install/server.log`: the server's log, appended across restarts (`--- start n` marks each).
- `install/data/`: kept for an invalid run.

## Files

| File                        | Role                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------ |
| `rng.ts`                    | seeded generator with per-worker forks                                                     |
| `history.ts`                | operation recorder, JSONL                                                                  |
| `message.ts`                | message builder and reader-side verification                                               |
| `checker-mail.ts`           | the set and IMAP-counter checks                                                            |
| `nemesis-plan.ts`           | the fault schedule from a seed                                                             |
| `timeline.ts`               | SVG                                                                                        |
| `summary.ts`, `duration.ts` | printing and option parsing                                                                |
| `run/`                      | the parts that start processes and open sockets: server, SMTP client, IMAP reader, the run |
| `cli.ts`                    | `npm run jepsen:local`                                                                     |
| `test/`                     | unit tests of the pure files; a checker self-test with a planted loss                      |

`cli.ts` and `run/` are excluded from the coverage gate (`coverage.config.json`): they need a live server and take
minutes. Their result is the run itself. The pure files are held to the gate.

## Reading a failure

Start at `result.json` `lost[].after`: the fault that preceded the acknowledgement and how long before it. Then find the
message in `history.jsonl` (`grep <id>`), and the server's view in `install/server.log` (`grep <queue id>` from the
250 reply). `timeline.svg` shows whether losses cluster after kills or pauses.
