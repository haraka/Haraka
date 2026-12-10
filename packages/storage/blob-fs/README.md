# @haraka/blob-fs

A `BlobStore` driver (`@haraka/core/blob`): content-addressed files at `<dir>/<ab>/<sha256>`, stored byte for byte.
The server's `store` service uses it when `store.ini [main] blob = fs` (the default); it runs in the server process.

```ts
const blobs = await createFsBlobStore({ dir: '/var/lib/haraka/blobs' })
```

## What it does

- Write path: stream to `<dir>/tmp` while hashing, fsync, hard-link into place (atomic, never replaces an existing
  blob), fsync the shard directory, unlink the tmp name. `commit()` resolves only after that. Concurrent commits to one
  shard share directory fsyncs: a commit waits for an fsync that started after its link.
- One shard level (256 directories), so concurrent commits often share a directory fsync.
- Each new blob still costs one file fsync; for more fs threads set `UV_THREADPOOL_SIZE` (default 4) in store
  processes.
- Identical bytes are stored once; a second commit returns `created: false` and refreshes the blob's mtime.
- Ranged reads; ids that are not lower-case sha256 hex are treated as missing (no path traversal).
- A `kill -9` leaves at most tmp files and unreferenced blobs. `sweep` removes both.

### Sweep safety rule

`sweep(referenced, { graceMs })` deletes a blob only when `referenced(id)` is false **and** its mtime is more than
`graceMs` old. Every commit sets or refreshes the mtime, so a blob whose mail store row has not committed yet stays
inside the grace period. The caller must commit the row that references a blob within `graceMs` of `commit()`
resolving. A sweep moves each candidate aside first and restores it when a writer refreshed it meanwhile; a crashed
sweep's leftovers are restored or deleted by the next one. Run one sweep at a time per directory.

## Public API

- `createFsBlobStore({ dir, pageSize? })` → `FsBlobStore` (a `BlobStore`: `writer`, `get`, `has`, `size`, `delete`,
  `list`, `sweep`, `close`).

- `fsync: false` (store.ini `[main] fsync = false`): no fsync of a new blob or its directory; a power loss can lose recent blobs, a process crash cannot.

## Configuration

`store.ini`, read by the server's `store` service:

| Key | Default |
| --- | --- |
| `[main] blob` | `fs` |
| `[fs] dir` | `store/blobs` (relative to the install root) |

## Standards

None; blob ids are SHA-256 hex.

## Depends on / used by

- Depends on: `@haraka/core`.
- Used by: haraka-suite (the `store` service), `@haraka/queue-sqlite` (the queue bodies).

## Tests

```sh
node --test 'packages/storage/blob-fs/test/**/*.test.ts'     # includes the kill -9 test
node packages/storage/blob-fs/test/fixtures/throughput.ts /tmp 3
```

`conformance.test.ts` runs `blobStoreConformance` (`conformance/store/blob-kit.ts`).

## Limits and gaps

- One file fsync per new blob caps throughput at a few hundred new blobs per second; `@haraka/blob-pack` is the
  batched alternative.
- Power loss is not tested (kill -9 only). On macOS, libuv's fsync is `F_FULLFSYNC`.
