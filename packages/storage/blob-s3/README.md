# @haraka/blob-s3

A `BlobStore` driver (the contract is in `@haraka/core/blob`) on S3-compatible object storage. No AWS SDK: a SigV4 signer (`signV4`, checked
against the AWS test suite and the S3 documentation examples) and a fetch-based client. The server's `store` service
selects it with `store.ini [main] blob = s3`.

```ts
const blobs = createS3BlobStore({
  endpoint: 'https://s3.eu-west-1.amazonaws.com',
  region: 'eu-west-1',
  bucket: 'mail-blobs',
  prefix: 'blobs/',
  accessKeyId,
  secretAccessKey,
})
```

## What it does

- Key = `prefix` + sha256. A writer keeps up to `spoolBytes` (1 MiB) in memory, then spools to a file in `tmpDir`;
  `commit()` HEADs the key (for `created`) and PUTs the bytes with `x-amz-content-sha256` = the id.
- Every commit PUTs, also for bytes already stored: that resets `LastModified`, which `sweep` uses as the age.
- Client calls: PUT, GET with Range, HEAD, DELETE, ListObjectsV2 with continuation, CreateBucket; virtual-host or
  path-style URLs (`forcePathStyle`).
- Errors: 404 → `BLOB_NOT_FOUND`; 416 (start past the end) → an empty stream; 5xx, 429 and network errors →
  temporary `BLOB_IO`; other statuses → permanent `BLOB_IO` with the S3 error code.

### Sweep safety rule

As blob-fs: an object is deleted only when `referenced(id)` is false and its `LastModified` is more than `graceMs`
old. The sweep re-reads `Last-Modified` just before each DELETE. One race remains: a deduplicating commit between
that HEAD and the DELETE. Keep `graceMs` well above the time from blob commit to row commit and above the clock skew to
the S3 server. Spool files older than `graceMs` are removed too.

## Public API

- `createS3BlobStore(options)` → `S3BlobStore` (a `BlobStore` plus `client`). Options: `endpoint`, `bucket`,
  `region` (default `us-east-1`), `accessKeyId`, `secretAccessKey`, `sessionToken`, `forcePathStyle`, `prefix`,
  `spoolBytes`, `tmpDir`, `pageSize` (≤ 1000).
- `createS3Client(options)` → `S3Client` (`url`, `request`, `createBucket`, `listPage`); `parseListPage`, `xmlText`.
- `signV4(request, credentials)`, `sha256Hex`, `uriEncode`, `amzDate`.

## Configuration

None read by the package. The server's `store` service passes `store.ini [s3]`: `endpoint`, `bucket`, `region`
(`us-east-1`), `access_key_id`, `secret_access_key`, `session_token`, `prefix`, `force_path_style` (false) and
`spool_dir` (`tmpDir`).

## Standards

- AWS Signature Version 4 (header signing, single-chunk payload).
- S3 REST API: PutObject, GetObject (Range), HeadObject, DeleteObject, ListObjectsV2, CreateBucket.
- RFC 3986 unreserved characters for URI encoding.

## Depends on / used by

- Depends on: `@haraka/core`.
- Used by: `haraka` (the `store` service; the bodies of `queue.ini store = postgres` with `[bodies] store = s3`).

## Tests

```sh
node --test 'packages/storage/blob-s3/test/**/*.test.ts'   # starts and removes an adobe/s3mock container (Docker)
```

`sigv4.test.ts` checks the signer against the vendored AWS vectors (`test/fixtures/sigv4-vectors.json`);
`s3.test.ts` runs `blobStoreConformance` on s3mock.

## Limits and gaps

- No multipart upload (one PUT, ≤ 5 GiB) and no retries on temporary errors (the caller retries).
- s3mock checks no signatures: SigV4 is proven by the AWS vectors only, not against a real AWS endpoint.
- One sweeper per bucket at a time.
