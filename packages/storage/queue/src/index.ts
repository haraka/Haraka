import { createExtensionPoint, createServiceRef } from '@haraka/core'
import type { OutboundTransport } from './outbound.ts'
import type { QueueStore } from './store.ts'

export type * from './item.ts'
export { bounceDestination, campaignOf, checkBounceReason, poolOf, queuedDestination, withPool } from './item.ts'
export type * from './tls-policy.ts'
export type * from './store.ts'
export { suspendKey, suspendKeysOf } from './store.ts'
export {
  afterGroup,
  compareKeys,
  deferredCategories,
  GROUP_BY,
  groupCursor,
  groupKey,
  groupMatches,
  summarize,
} from './summary.ts'
export type * from './outbound.ts'
export { hintQueue, isQueueHint, QUEUE_HINT, type QueueHintMessage } from './hint.ts'
export { junkNote } from './junk.ts'
export { messageIdOf, type QueueChannels, queuedEvents, readMessageId, watchMessageId } from './events.ts'
export { type BodyPart, NONCE_BYTES, writeBodies } from './bodies.ts'
export { BOUNCE_LANE, OUTBOUND_LANE, routedByDns } from './lanes.ts'
export * from './local.ts'
export * from './sender.ts'
export * from './srs.ts'
export { deliveryLogContext } from './log-context.ts'
export { makeAddress } from './qfile.ts'
export { createFsQueueStore, FsQueueStore, type FsQueueStoreOptions, partitionOf } from './fs-store.ts'

export const queueStoreRef = createServiceRef<QueueStore>('queue.store')
export const queueStoresExtensionPoint = createExtensionPoint<{
  add(name: string, create: (opts: Readonly<Record<string, unknown>>) => QueueStore): void
}>('queue.stores')
export const outboundTransportsExtensionPoint = createExtensionPoint<{ add(transport: OutboundTransport): void }>(
  'queue.outboundTransports',
)
