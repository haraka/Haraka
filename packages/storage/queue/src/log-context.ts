import type { LogContext, TenantId } from '@haraka/core'
import type { QueueItem } from './item.ts'

/** The ids every delivery line carries: the queue item, and the SMTP transaction it came from (00 §3.2.14.4). */
export function deliveryLogContext(item: QueueItem): LogContext {
  return {
    queue_id: item.id,
    trace_id: item.traceId,
    ...(item.origin.txn !== null && { txn_id: item.origin.txn }),
    ...(item.tenant !== null && { tenant: item.tenant as TenantId }),
  }
}
