import { type LogContext, logScope, type SessionId, type TransactionId } from '@haraka/core'

import type { HookRunner, LegacyHookTarget } from './runner.ts'

/** The ids of a compat connection: `<uuid>`, or `<uuid>.<n>` while transaction n is open. */
export function connectionContext(conn: { uuid: string; tran_count: number }): LogContext {
  const conn_id = conn.uuid as SessionId
  return conn.tran_count > 0 ? { conn_id, txn_id: `${conn.uuid}.${conn.tran_count}` as TransactionId } : { conn_id }
}

/**
 * Runs one legacy phase inside the connection's log scope (00 §3.2.14.2): a plugin calling `this.loginfo(msg)` without
 * the connection, now or from a later callback, still logs the connection or transaction ID.
 */
export function runPhase(
  runner: HookRunner,
  hook: string,
  conn: LegacyHookTarget & { uuid: string; tran_count: number },
  params?: unknown,
) {
  return logScope.run(connectionContext(conn), () => runner.run(hook, conn, params))
}
