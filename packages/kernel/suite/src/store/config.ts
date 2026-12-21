import type { Infer, Shape } from '@haraka/config/schema'

/**
 * `store.ini`: chooses and configures the four drivers (08 §3). Driver-specific options live in each driver's own
 * section (`[sqlite]`, `[postgres]`, `[fs]`, `[s3]`, `[redis]`), validated by the driver's schema.
 */
export const storeConfigShape = {
  main: {
    /** Mail store: `sqlite`, `postgres`, `memory`, or a driver a plugin registered. */
    driver: 'string=sqlite',
    /** Message bodies: `fs`, `pack`, `s3`, `memory`, or a registered driver. */
    blob: 'string=fs',
    /** Full-text search: `fts5`, `fts5-inline`, `postgres`, `none`, or a registered driver. */
    search: 'string=fts5',
    /** Change notification between processes: `in-process` or `postgres`. */
    notifier: 'string=in-process',
    /** Largest message the store accepts (IMAP APPEND, JMAP upload, delivery). */
    max_message_size: 'bytes=50MB',
    /**
     * False: the mail store syncs nothing (store-sqlite `synchronous = OFF`, blob-fs and blob-pack without fsync).
     * A process crash loses nothing; a power loss or kernel crash can lose recently stored mail.
     */
    fsync: 'bool=true',
  },
  processes: {
    /** store-sqlite only. One process measured ≥4,000 msg/s; the second spreads accounts. */
    count: 'int=2',
    /** The store processes' unix sockets; default `sockets` beside `[sqlite] dir`. */
    socket_dir: 'path?',
  },
  limits: {
    /** Rows per driver statement and per STORE page (05 §8.3: short steps). */
    page_size: 'int=500',
    /** store-sqlite: the longest a commit group waits for more calls. */
    group_commit_window: 'duration=2ms',
  },
  gc: {
    /**
     * How often the blob GC runs, once per install: it removes blobs no message or file names and no upload still
     * needs (they are kept 48 hours). 0 turns it off; `haraka store gc` runs it by hand.
     */
    interval: { type: 'duration', default: '1d', min: 0 },
  },
  /** docs/reference/sharing.md "Config". */
  sharing: {
    /** False: every protocol sees only the actor's own account, as before sharing. */
    enabled: 'bool=true',
    /** How long a session trusts the group memberships it read. */
    membership_ttl: 'duration=60s',
    /** Entries per object ACL (jmap-mail-sharing §3.5). */
    max_grants: 'int=100',
    /** Users may grant `anyone` (admins always may). */
    users_may_share_with_anyone: 'bool=false',
    /** `tenant`: a new account's calendar template gives `anyone` free/busy. */
    freebusy: 'enum:tenant|none=tenant',
    /** The read-only company address book. */
    directory_book: 'bool=true',
  },
  defaults: {
    /** Created with each new account; Sent, Drafts, Trash, Junk and Archive get their RFC 6154 special use. */
    mailboxes: 'list=INBOX,Sent,Drafts,Trash,Junk,Archive',
  },
} as const satisfies Shape

export type StoreConfig = Infer<typeof storeConfigShape>
