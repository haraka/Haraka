import { HarakaError } from './errors.ts'

/**
 * Store error codes. Each maps to one IMAP response code (RFC 5530) and one JMAP error, so protocol layers never
 * parse messages. `temporary` errors become IMAP `NO [UNAVAILABLE]` / SMTP 4xx.
 */
export type StoreErrorCode =
  /** [NONEXISTENT] */
  | 'STORE_NO_MAILBOX'
  /** UIDs that vanished between view and call; usually reported per UID instead. */
  | 'STORE_NO_MESSAGE'
  /** [ALREADYEXISTS] */
  | 'STORE_EXISTS'
  /** [OVERQUOTA] */
  | 'STORE_OVER_QUOTA'
  /** [TOOBIG] */
  | 'STORE_TOO_BIG'
  /** [NOPERM] */
  | 'STORE_NO_PERMISSION'
  /** [INUSE]: e.g. deleting a mailbox another session holds when the driver cannot. */
  | 'STORE_IN_USE'
  /** [LIMIT]: mailbox count, name length, keyword count. */
  | 'STORE_LIMIT'
  /** [CANNOT]: invalid name, rename INBOX into its own child, delete with children. */
  | 'STORE_CANNOT'
  /** UIDVALIDITY changed under the session: it must reselect. */
  | 'STORE_UIDVALIDITY'
  /** A UID or MODSEQ invariant would break; never retried. */
  | 'STORE_INVARIANT'
  /** [UNAVAILABLE]: store process down, database unreachable, lock timeout. */
  | 'STORE_UNAVAILABLE'
  /** [CORRUPTION]: checksum or verify failure. */
  | 'STORE_CORRUPT'
  | 'STORE_SCHEMA'
  | 'BLOB_NOT_FOUND'
  | 'BLOB_IO'
  | 'SEARCH_UNAVAILABLE'

/** Thrown by the mail store and the blob drivers; protocol layers check `instanceof StoreError` and its `code`. */
export class StoreError extends HarakaError<StoreErrorCode> {}
