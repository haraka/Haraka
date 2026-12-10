import type { PluginName } from './ids.ts'

/**
 * One transaction change (00 §3.2.4). Paths are RFC 6901 JSON pointers into the MTA Hooks hook request
 * (draft-degennaro-mta-hooks-02 §5.2: `/envelope/from`, `/envelope/to/2/status`, `/message/headers/0`); state the
 * draft has no property for lives under `/ext/com.harakamail/...` (§5.8, e.g. `/ext/com.harakamail/relaying`).
 * So a scanner's JSON Patch maps onto entries one to one, and the log doubles as the DKIM2 per-hop change record.
 */
export interface ChangeLogEntry {
  readonly seq: number
  readonly plugin: PluginName | 'core'
  readonly hook: string
  readonly op: 'add' | 'remove' | 'replace'
  readonly path: string
  readonly before?: unknown
  readonly after?: unknown
  readonly at: number
}

export interface ChangeLog {
  readonly entries: readonly ChangeLogEntry[]
  since(seq: number): readonly ChangeLogEntry[]
}
