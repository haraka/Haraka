import { type ContextSpec, type ContextView, type HookTable, SERVER_SCOPE } from '@haraka/core'
import type { DeliveryAttempt, OutboundHooks } from '@haraka/queue'

class DeliveryView implements ContextView {
  readonly scope = SERVER_SCOPE
  readonly session = null
  readonly txn = null
  readonly server = null
  readonly results = null
  readonly relaying = false
  readonly delivery: DeliveryAttempt
  constructor(delivery: DeliveryAttempt) {
    this.delivery = delivery
  }
  get key(): object {
    return this.delivery.item
  }
  /** Bound to queue_id and the original txn_id + trace_id, so inbound and outbound lines join (00 §3.2.14.4). */
  get logContext() {
    const item = this.delivery.item
    return {
      queue_id: item.id,
      trace_id: item.traceId,
      ...(item.origin.txn && { txn_id: item.origin.txn }),
      ...(item.tenant && { tenant: item.tenant }),
    }
  }
}

/** Outbound hooks run for one delivery attempt; `ctx.delivery` is that attempt. */
export const deliveryContext: ContextSpec<DeliveryAttempt> = { view: (attempt) => new DeliveryView(attempt) }

/** The runtime half of `OutboundHooks`, for the server's composed `HookTable`. `pre_send_trans_email` is s-server's. */
export const outboundHookTable: Omit<HookTable<OutboundHooks>, 'pre_send_trans_email'> = {
  send_email: { kind: 'decide', context: deliveryContext, decisions: ['accept', 'tempfail'] },
  route: { kind: 'transform', context: deliveryContext, decisions: ['reject', 'tempfail'] },
  get_mx: { kind: 'provide', context: deliveryContext, decisions: ['tempfail', 'reject'] },
  tls_policy: { kind: 'transform', context: deliveryContext },
  select_egress: { kind: 'transform', context: deliveryContext },
  deferred: { kind: 'decide', context: deliveryContext, decisions: ['discard', 'tempfail'] },
  bounce: { kind: 'decide', context: deliveryContext, decisions: ['discard'] },
  delivered: { kind: 'observe', context: deliveryContext },
  delayed: { kind: 'observe', context: deliveryContext },
}
