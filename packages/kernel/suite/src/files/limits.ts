/**
 * Protocol-visible limits and reserved names. Operator knobs are `files.ini` (`config.ts`); everything here is a
 * constant because JMAP capability values, WebDAV behaviour or other code rely on it.
 */

/** JMAP `maxSizeFileNodeName` (draft-ietf-jmap-filenode-22 §2.1 needs at least 100). UTF-8 bytes. */
export const MAX_NAME_BYTES = 255

/** JMAP `maxFileNodeDepth`: a node has at most one fewer ancestors than this. A top-level node is at depth 1. */
export const MAX_DEPTH = 32

/** The UTF-8 bytes of the names on a path plus one separator between names. */
export const MAX_PATH_BYTES = 1024

export const MAX_CHILDREN = 100_000

/** Nodes in one copy, or in one destroy that must report its descendants. */
export const MAX_SUBTREE_NODES = 10_000

/** Rows removed per commit by a purge. */
export const PURGE_BATCH = 1000

/** The largest `files.ini [limits] max_file_size`: the S3 blob store writes a file with one PUT (5 GiB). */
export const MAX_FILE_SIZE_CEILING = 5 * 1024 ** 3

/** Seconds. RFC 4918 §6.6 lets the server choose the timeout. */
export const LOCK_MIN_SECONDS = 30
export const LOCK_DEFAULT_SECONDS = 3600
export const LOCK_MAX_SECONDS = 86_400

export const MAX_LOCKS_PER_ACCOUNT = 1000

/** Bytes of a `DAV:owner` body. */
export const LOCK_OWNER_BYTES = 4096

/** JMAP `forbiddenNameChars`. */
export const FORBIDDEN_NAME_CHARS = '<>:"\\|?*'

/** The top-level directory with role `trash`. */
export const TRASH_NAME = 'Trash'

/** WebDAV shows a virtual folder of this name at the top level, so no real top-level node may take it. */
export const SHARED_WITH_ME_NAME = 'Shared with me'

export const ROOT_ID = 'root'

/** Rows one `FileStore.query` examines. */
export const QUERY_MAX_ROWS = 10_000
