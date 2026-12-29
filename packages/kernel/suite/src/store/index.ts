import { createExtensionPoint, createServiceRef } from 'haraka/core'
import type { StoreService } from './account-store.ts'
import type { BlobStore } from './blob.ts'
import type { MailStoreDriver } from './driver.ts'
import type { Notifier } from './notifier.ts'
import type { SearchIndex } from './search.ts'

export type * from './model.ts'
export type * from './changes.ts'
export * from './errors.ts'
export * from './blob.ts'
export type * from './search.ts'
export * from './search-text.ts'
export * from './address-search.ts'
export * from './search-planner.ts'
export * from './search-indexer.ts'
export * from './memory/search.ts'
export type * from './notifier.ts'
export type * from './driver.ts'
export type * from './account-store.ts'
export * from './config.ts'
export * from './uidset.ts'
export * from './beacon.ts'
export * from './memory/blob.ts'
export * from './memory/notifier.ts'
export * from './memory/driver.ts'
export * from './flags.ts'
export * from './names.ts'
export * from './query.ts'
export * from './thread.ts'
export * from './decode.ts'
export * from './service.ts'
export * from './backup.ts'
export * from './hold.ts'
export {
  changeSeenAs,
  type EngineOptions,
  isPrivate,
  metadataName,
  metaOf,
  overlaySeen,
  readableBy,
  readsUserState,
  StoreEngine,
  type UserScope,
  userScope,
  withoutSeen,
} from './core/engine.ts'
export { engineDriver, type EngineRunner, type EngineDriverOptions } from './core/driver.ts'
export type * from './core/tables.ts'
export type * from './core/groupware-tables.ts'
export type * from './core/files-tables.ts'
export { MemoryTables, INITIAL_ACCOUNT } from './memory/tables.ts'
export * from './groupware/engine.ts'
export * from './groupware/match.ts'
export * from './groupware/steps.ts'
export * from './groupware/driver.ts'
export * from './groupware/memory-tables.ts'
export * from './groupware/service.ts'
export * from './files/steps.ts'
export type * from './files/types.ts'
export * from './files/memory-tables.ts'
export * from './files/engine.ts'
export * from './files/driver.ts'
export * from './files/service.ts'
export * from './sharing/contract.ts'
export * from './sharing/memory-index.ts'
export * from './sharing/driver.ts'
export {
  DEFAULT_SHARING_CONFIG,
  type OthersWrite,
  type SharingConfig,
  accessKey,
  isAccessKey,
} from './sharing/core.ts'
export * from './sharing/service.ts'
export { filesRefusals } from './sharing/files-view.ts'
export * from 'haraka/core/submission'
export { ACCOUNT_OPENS, onlyReplies } from './sharing/groupware-view.ts'
export { mayFlag } from './sharing/mail-view.ts'

type Factory<T> = (options: Readonly<Record<string, unknown>>) => T | Promise<T>

export const storeServiceRef = createServiceRef<StoreService>('store.service')

/** Drivers register by name; `store.ini [main]` picks one of each. */
export const storeDriversExtensionPoint = createExtensionPoint<{
  mailStore(name: string, create: Factory<MailStoreDriver>): void
  blobStore(name: string, create: Factory<BlobStore>): void
  searchIndex(name: string, create: Factory<SearchIndex>): void
  notifier(name: string, create: Factory<Notifier>): void
}>('store.drivers')
