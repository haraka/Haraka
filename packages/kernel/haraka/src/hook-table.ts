import {
  type Action,
  type ContextSpec,
  type ContextView,
  type HookInfo,
  type HookTable,
  type LogContext,
  SERVER_SCOPE,
  type Session,
  serverContext,
  sessionContext,
  type Transaction,
  transactionContext,
} from '@haraka/core'
import { outboundHookTable } from '@haraka/outbound'
import type { OutboundHooks } from '@haraka/queue'
import type { HarakaHooks } from './hooks.ts'

export const VERDICT: readonly Action[] = ['accept', 'reject', 'tempfail', 'disconnect']
export const REFUSE: readonly Action[] = ['reject', 'tempfail', 'disconnect']

/**
 * A context for hooks whose target is not an SMTP session (IMAP, store events, delivery): the ids come from the
 * target's own fields. The package that owns the hooks replaces it with its own spec through `createHookTable`.
 */
export const targetContext: ContextSpec<unknown> = {
  view(target): ContextView {
    const t = (target ?? {}) as Record<string, unknown>
    const ctx: Record<string, unknown> = {}
    for (const key of ['conn_id', 'txn_id', 'queue_id', 'cmd_id', 'trace_id', 'account', 'tenant'] as const) {
      if (typeof t[key] === 'string') ctx[key] = t[key]
    }
    if (typeof t.id === 'string' && ctx.queue_id === undefined && ctx.conn_id === undefined) ctx.conn_id = t.id
    if (Object.keys(ctx).length === 0) ctx.scope = 'worker:0'
    return {
      scope: SERVER_SCOPE,
      session: null,
      txn: null,
      server: null,
      results: null,
      logContext: ctx as LogContext,
      key: (target ?? targetContext) as object,
      relaying: false,
    }
  },
}

/** A hook whose target is not an SMTP session, for an extension's hook-table entries. */
export const targetHook = (kind: HookInfo['kind'], decisions?: readonly Action[]): HookInfo<never> =>
  ({ kind, context: targetContext, ...(decisions && { decisions }) }) as HookInfo<never>

/**
 * Runtime facts of every hook in `HarakaHooks`, and an extension's hooks; `sessionOf` finds a transaction's
 * session (the kernel's view needs it).
 */
export function createHookTable(
  sessionOf: (txn: Transaction) => Session,
  extensionHooks: Readonly<Record<string, HookInfo<never>>> = {},
): HookTable<HarakaHooks> {
  const txn = transactionContext(sessionOf)
  const s = (kind: HookInfo['kind'], decisions?: readonly Action[], extra: Partial<HookInfo<Session>> = {}) =>
    ({ kind, context: sessionContext, ...(decisions && { decisions }), ...extra }) as HookInfo<never>
  const t = (kind: HookInfo['kind'], decisions?: readonly Action[]) =>
    ({ kind, context: txn, ...(decisions && { decisions }) }) as HookInfo<never>
  // a message the server generated (a DSN, a TLS report) or a v3 plugin sent has no session (legacy/outbound.ts)
  const sendTrans: ContextSpec<Transaction> = {
    view: (target) =>
      sessionOf(target)
        ? txn.view(target)
        : {
            scope: target.scope,
            session: null,
            txn: target,
            server: null,
            results: target.results,
            logContext: { txn_id: target.id, trace_id: target.traceId },
            key: target,
            relaying: false,
          },
  }
  const server = (kind: HookInfo['kind']) => ({ kind, context: serverContext }) as HookInfo<never>
  const table: Record<keyof HarakaHooks, HookInfo<never>> = {
    init_master: server('lifecycle'),
    init_child: server('lifecycle'),
    init_http: server('lifecycle'),
    init_wss: server('lifecycle'),
    log: server('observe'),
    connect_init: s('lifecycle', undefined, { crashCloses: true }),
    lookup_rdns: s('provide', REFUSE, { crashCloses: true }),
    connect: s('decide', VERDICT, { crashCloses: true }),
    tls_cert: s('provide', []),
    capabilities: s('transform', []),
    unrecognized_command: s('decide', [...REFUSE, 'reply']),
    helo: s('decide', VERDICT),
    ehlo: s('decide', VERDICT),
    auth: s('decide', VERDICT),
    mail: t('decide', VERDICT),
    rcpt_rewrite: t('transform', REFUSE),
    rcpt: t('decide', VERDICT),
    rcpt_ok: t('decide', VERDICT),
    data: t('decide', VERDICT),
    body_filter: t('transform', []),
    data_post: t('decide', [...VERDICT, 'discard', 'quarantine']),
    max_data_exceeded: t('decide', ['reject', 'disconnect']),
    queue: t('provide', [...REFUSE, 'discard', 'quarantine']),
    queue_outbound: t('provide', [...REFUSE, 'discard', 'quarantine']),
    queue_ok: t('observe'),
    vrfy: s('decide', VERDICT),
    noop: s('decide', REFUSE),
    rset: s('lifecycle'),
    quit: s('lifecycle'),
    reset_transaction: s('lifecycle'),
    disconnect: s('observe'),
    deny: s('decide', ['accept']),
    pre_send_trans_email: { kind: 'lifecycle', context: sendTrans } as HookInfo<never>,
    ...(outboundHookTable as unknown as Record<Exclude<keyof OutboundHooks, 'pre_send_trans_email'>, HookInfo<never>>),
  }
  return { ...table, ...extensionHooks } as HookTable<HarakaHooks>
}
