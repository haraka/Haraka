import type { Infer, Shape } from '@haraka/config/schema'

/** `retention.ini`: read by the suite's `store` service at start. */
export const retentionConfigShape = {
  main: {
    /** False: no hold is asked, no job runs, no API: the store behaves as without this package. */
    enabled: 'bool=false',
    /** Time between scheduled runs, counted from the last run of any node. */
    interval: 'duration=24h',
  },
  archive: {
    /** `fs` (`dir`, under the install root) or `s3` (store.ini `[s3]` endpoint and credentials). */
    store: 'enum:fs|s3=fs',
    /** `fs`: the archive directory, relative to the install root. */
    dir: 'string=store/archive',
    /** s3: the bucket; default store.ini `[s3] bucket`. */
    bucket: 'string?',
    /** s3: the key prefix, empty or ending in `/`. */
    prefix: 'string=retention/',
  },
  hold: {
    /** How long a process trusts the holds it read; a hold set on another node applies within this. */
    refresh: 'duration=10s',
  },
  tombstones: {
    /** Change-log entries (expunge tombstones, deleted calendar objects) older than this are trimmed; 0 keeps all. */
    max_age: 'duration=0s',
  },
} as const satisfies Shape

export type RetentionConfig = Infer<typeof retentionConfigShape>
