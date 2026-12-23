import type { Shape } from '@haraka/config/schema'

/** `backup.ini`: read by the suite's `store` service at start; `haraka backup` reads it too. */
export const backupConfigShape = {
  backup: {
    /**
     * Where the scheduled backup goes: a directory, or `s3://bucket/prefix` with the connection of `store.ini [s3]`
     * (`endpoint`; the keys, else AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, else the role of the EC2 instance). Empty: no scheduled backup; `haraka backup <dest>` still works.
     */
    dest: 'string=',
    /** Time between scheduled backups; 0 turns them off. */
    interval: { type: 'duration', default: '24h', min: 0 },
    /**
     * Daily sets kept; a successful run deletes the older ones (the blob segments they share are never deleted). 0 never
     * deletes: use it when the destination refuses deletes, and expire `daily/` with a bucket lifecycle rule.
     */
    keep: { type: 'int', default: 14, min: 0 },
    /** A failed run, or no success for this long, mails the operators (at most once a day) until a run succeeds. */
    alert_after: { type: 'duration', default: '36h', min: 0 },
    /** Drivers you back up another way (`postgres`, `ldap`): without a contributor for each driver in use, a backup fails. */
    skip: 'list=',
  },
} as const satisfies Shape
