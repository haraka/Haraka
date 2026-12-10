# @haraka/blob-pack

A `BlobStore` driver for `@haraka/store` that appends blobs to shared segment files with one fsync per batch, indexed
in SQLite. When `store.ini` sets `driver = sqlite`, `blob = pack` and `[processes] count > 0`, each store process `i` owns an
exclusive shard at `<pack.dir>/shard-<i>/` (`exclusive: true`): single writer, zero cross-process SQLite locking, and
local segment fsyncs inside that store process's commit rounds. Deduplication is per store shard rather than global
across shards; cross-account operations copy blobs to the destination shard on append. With `[processes] count = 0` or
another mail driver, one unsharded pack directory runs in the server process.

## What it does

- Appends each blob as a record (52-byte header + bytes) to the process's active segment; a segment is sealed at
  `segmentBytes`. Each process writes its own segment, so several processes share one directory.
- Group commit: one fsync (F_FULLFSYNC on macOS) per batch of up to `batchBytes`, then the batch is indexed (id →
  segment, offset, length) in `index.sqlite`.
- Content-addressed dedup; ranged reads with a bounded 16-handle LRU of read-only segment handles and direct single-read
  path for blobs up to 64 KiB; writers hold `spoolBytes` in memory, then spool to `<dir>/tmp`. A process drops its
  handle of a segment another process retired and unlinked when it next reads (the catalog says whether anything was
  committed elsewhere) and at least once a minute, so the file's blocks are freed.
- Recovery: re-scans dead writers' segment tails and adopts unindexed segment files; owner liveness is pid + boot time.
- GC: `sweep` deletes unreferenced blobs older than `graceMs` (the blob-fs rule), then compacts sealed segments whose
  live bytes are below `compactBelow`, and retires empty ones.
- `verify` (reads every blob back against its id and header), `repair` (repoints damaged rows to intact copies, drops
  rows with none), `rebuild` (moves the index aside and re-indexes from the records).

## Public API

- `createPackBlobStore(options)` → `PackBlobStore` (a `BlobStore` plus `verify`, `repair`, `compact`). Options: `dir`,
  `segmentBytes` (64 MiB), `spoolBytes` (1 MiB), `batchBytes` (16 MiB), `compactBelow` (0.5), `pageSize`, `sync`,
  `checkpoint`, `fsync`, `exclusive` (sole writer; commits synchronously without cross-process lock polling).
- `packConfigShape`, `PackConfig`, `packOptions(cfg, baseDir)`: the `store.ini [pack]` section.
- `packCli(argv)`, `rebuildPackIndex(dir)`; CLI:

```sh
node packages/storage/blob-pack/src/cli.ts verify|repair|rebuild <dir>   # repair and rebuild need every other user stopped
```

- `fsync: false` (store.ini `[main] fsync = false`): no segment or new-segment directory sync, catalog `synchronous = OFF`; recovery and compaction still sync.

## Configuration

`store.ini`, read by the server's `store` service:

| Key | Default |
| --- | --- |
| `[main] blob` | `fs`; set `pack` to use this driver |
| `[pack] dir` | `blobs-pack` (relative to the install root) |
| `[pack] segment_size` | `64MB` |
| `[pack] spool_size` | `1MB` |
| `[pack] batch_size` | `16MB` |
| `[pack] compact_below` | `0.5` |

## Standards

None; blob ids are SHA-256 hex.

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config/schema`, `@haraka/store`.
- Used by: `haraka` (the `store` service).

## Tests

```sh
node --test 'packages/storage/blob-pack/test/**/*.test.ts'
CRASH_ITERATIONS=300 node --test packages/storage/blob-pack/test/crash.test.ts packages/storage/blob-pack/test/store-crash.test.ts
node conformance/blob/pack-bench.ts --drivers pack,fs --concurrency 1,8,32,128 --seconds 3
```

`conformance.test.ts` runs the blob conformance kit in two configurations; `crash.test.ts` kill -9s writer processes
and a compacting sweeper sharing one directory (`conformance/blob/`).

## Limits and gaps

- Through one store process (F_FULLFSYNC, 128 writers), 1 account reaches 1,617–1,863 new msg/s with the `sync` seam;
  8 accounts stay at 700–754, below the 1,000 target (eight WAL fsyncs per round). Linux is not measured.
- Power loss is not testable on macOS; recovery is tested by editing the index.
- Cross-process races (sweep against a dedup touch, two compactions of one segment) are exercised only by the crash
  kit.
