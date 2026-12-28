# @haraka/postgres

## 4.0.0-alpha.6

### Patch Changes

- 0008c41: feat(queue): filter queue items by id

## 4.0.0-alpha.5

### Patch Changes

- 6b27e4c: feat(files): postgres files tables, schema 5

## 4.0.0-alpha.4

### Patch Changes

- 75fa9b2: fix(jmap): EmailDelivery only for delivered mail
- 2e481ba: fix(postgres): unescape long jsonb strings
- eb37c99: fix(postgres): ignore a NOTIFY that is not a beacon
- 4d3f9bc: fix(queue): reclaim only leases of this host
- 18cae8b: perf(postgres): stop counting ready items per poll
- 87506d4: fix(postgres): share one transaction helper
- 83c0afe: fix(queue): release leases of an aborted lease call
- 89cabd4: perf(postgres): batch per-row admin and sync queries
- a8d93a8: fix(queue): reject a bad list cursor as RangeError
- 458bce3: chore(deps): drop unused runtime dependencies
- 3dd0188: fix(postgres): rename children of non-BMP mailboxes
