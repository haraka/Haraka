import type { PluginName } from './ids.ts'

/**
 * One edit to a transaction: what changed, where, and which plugin made it. Paths are RFC 6901 JSON pointers into the
 * MTA Hooks hook request (draft-degennaro-mta-hooks-02 §5.2: `/envelope/from`, `/envelope/to/2/status`,
 * `/message/headers/0`); state the draft has no property for lives under `/ext/com.harakamail/...` (§5.8, e.g.
 * `/ext/com.harakamail/relaying`). So a scanner's JSON Patch maps onto entries one to one, and the log doubles as the
 * DKIM2 per-hop change record.
 */
export interface ChangeLogEntry {
  /** The entry number; later entries have higher numbers. */
  readonly seq: number
  /** The plugin that made the change, or `core`. */
  readonly plugin: PluginName | 'core'
  /** The hook it ran in. */
  readonly hook: string
  /** What happened: `add`, `remove` or `replace`. */
  readonly op: 'add' | 'remove' | 'replace'
  /** An RFC 6901 JSON pointer to the changed part. */
  readonly path: string
  /** The value before the change. */
  readonly before?: unknown
  /** The value after the change. */
  readonly after?: unknown
  /** Epoch milliseconds of the change. */
  readonly at: number
}

/** Every edit plugins made to a transaction, in order. */
export interface ChangeLog {
  /** All entries so far. */
  readonly entries: readonly ChangeLogEntry[]
  /** The entries after `seq`. */
  since(seq: number): readonly ChangeLogEntry[]
}
