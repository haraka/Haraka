import { messageIndexer } from '@haraka/message-index'
import {
  type BlobStore,
  createStoreService,
  type MailStoreDriver,
  type Notifier,
  type SearchIndex,
  storeServiceRef,
} from '@haraka/store'
import { type CreateServerOptions, createServer as createMta, type Server } from 'haraka'
import { suite } from './extension.ts'

export interface SuiteServerOptions extends CreateServerOptions {
  /** Injected store drivers; the test kit passes in-memory drivers that pass the conformance kit (08 §3). */
  readonly store?: {
    readonly mailStore: MailStoreDriver
    readonly blobs: BlobStore
    /** Omitted: text searches scan the stored indexes. */
    readonly search?: SearchIndex
    readonly notifier: Notifier
  }
}

/** `haraka`'s `createServer` with the suite: its services, hooks, plugins and the library-mode `store` option. */
export function createServer(options: SuiteServerOptions): Promise<Server> {
  const { store, ...rest } = options
  const given = rest.services ?? []
  const provided =
    store && !given.some((p) => p.ref.id === storeServiceRef.id)
      ? [
          {
            ref: storeServiceRef,
            impl: createStoreService({
              driver: store.mailStore,
              blobs: store.blobs,
              notifier: store.notifier,
              indexer: messageIndexer,
              ...(store.search ? { search: store.search } : {}),
            }),
          },
        ]
      : []
  return createMta({ ...rest, services: [...provided, ...given], extensions: [suite, ...(rest.extensions ?? [])] })
}
