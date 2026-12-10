import type { BlobStore, MailStoreDriver, Notifier, SearchIndex } from '@haraka/store'

export type Factory<T> = (options: Readonly<Record<string, unknown>>) => T | Promise<T>

/** Drivers plugins add through `storeDriversExtensionPoint`, by the name store.ini `[main]` selects. */
export interface StoreDriverRegistry {
  readonly mailStore: Map<string, Factory<MailStoreDriver>>
  readonly blobStore: Map<string, Factory<BlobStore>>
  readonly searchIndex: Map<string, Factory<SearchIndex>>
  readonly notifier: Map<string, Factory<Notifier>>
}

export const storeDriverRegistry = (): StoreDriverRegistry => ({
  mailStore: new Map(),
  blobStore: new Map(),
  searchIndex: new Map(),
  notifier: new Map(),
})
