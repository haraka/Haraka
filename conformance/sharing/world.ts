import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AccountId } from 'haraka/core'
import type { GroupwareDriver } from 'haraka-suite/store'
import {
  type Actor,
  type BlobStore,
  createGroupwareService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createFilesService,
  createMemoryDriver,
  createMemoryFilesDriver,
  createMemoryGroupwareDriver,
  createMemoryShareIndex,
  createSharingService,
  createStoreService,
  DEFAULT_GROUPWARE_DEFAULTS,
  groupwareSharingDriver,
  type LegalHold,
  type MailStoreDriver,
  type Notifier,
  type OthersWrite,
  type ShareIndexDriver,
  type SharingConfig,
  type SharingService,
  type FilesDriver,
  type StoreFilesService,
  type StoreGroupwareService,
  type StoreService,
} from 'haraka-suite/store'
import { createSqliteDriver, createSqliteShareIndex } from '#suite/store-sqlite/index'
import { fixtureIndexer } from '../store/fixture-index.ts'
import { CAST, fixtureResolver } from './principals.ts'

/** What a driver under test hands the sharing kit: fresh, empty storage per call. */
export interface SharingHarness {
  readonly name: string
  open(): Promise<SharingParts>
}

export interface SharingParts {
  readonly driver: MailStoreDriver
  readonly blobs: BlobStore
  readonly groupware: GroupwareDriver
  /** Absent for a driver without files yet. */
  readonly files?: FilesDriver
  readonly index: ShareIndexDriver
  destroy(): Promise<void>
}

/** The files half of a store driver, where it has one: a driver without it runs the other kinds only. */
export const filesOf = (driver: object): { readonly files?: FilesDriver } => {
  const { files } = driver as { files?: FilesDriver }
  return files ? { files } : {}
}

export const memorySharingHarness: SharingHarness = {
  name: 'memory',
  async open() {
    return {
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      groupware: createMemoryGroupwareDriver(),
      files: createMemoryFilesDriver(),
      index: createMemoryShareIndex(),
      destroy: async () => {},
    }
  },
}

/** store-sqlite in this process, its groupware half and `sharing.sqlite`, in a temporary directory. */
export const sqliteSharingHarness: SharingHarness = {
  name: 'sqlite',
  async open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-s1-sharing-'))
    const driver = createSqliteDriver({ dir: path.join(dir, 'accounts') })
    const index = createSqliteShareIndex(path.join(dir, 'sharing.sqlite'))
    return {
      driver,
      blobs: createMemoryBlobStore(),
      groupware: driver.groupware,
      ...filesOf(driver),
      index,
      async destroy() {
        await driver.close()
        fs.rmSync(dir, { recursive: true, force: true })
      },
    }
  },
}

/** store-sqlite on a directory that outlives the harness: the sharing crash loop reopens it after a kill. */
export function sqliteDirHarness(dir: string): SharingHarness {
  return {
    name: 'sqlite',
    async open() {
      const driver = createSqliteDriver({ dir: path.join(dir, 'accounts') })
      const index = createSqliteShareIndex(path.join(dir, 'sharing.sqlite'))
      return {
        driver,
        blobs: createMemoryBlobStore(),
        groupware: driver.groupware,
        ...filesOf(driver),
        index,
        destroy: () => driver.close(),
      }
    },
  }
}

export type Who = keyof typeof CAST

export interface World {
  readonly store: StoreService
  readonly groupware: StoreGroupwareService
  /** Absent when the harness has no files driver. */
  readonly files: StoreFilesService | undefined
  readonly sharing: SharingService
  readonly principals: ReturnType<typeof fixtureResolver>
  readonly notifier: Notifier
  readonly parts: SharingParts
  /** The wall clock the service reads; tests move it for membership TTLs. */
  now: number
  actor(who: Who): Promise<Actor>
  close(): Promise<void>
}

export const ACCOUNTS: readonly AccountId[] = ['alice', 'bob', 'carol', 'dave', 'erin', 'support'] as AccountId[]

/** The store, groupware store and sharing service over one harness, with the cast's accounts. */
export async function openWorld(
  h: SharingHarness,
  config: Partial<SharingConfig> = {},
  hold?: LegalHold,
  othersWrite?: OthersWrite,
  /** Wraps the files service the sharing service gets, to fail it in a way a test needs. */
  wrapFiles?: (files: StoreFilesService) => StoreFilesService,
): Promise<World> {
  const parts = await h.open()
  const notifier = createInProcessNotifier()
  const store = createStoreService({
    driver: parts.driver,
    blobs: parts.blobs,
    notifier,
    indexer: fixtureIndexer(),
    // a blob written this instant is old enough to sweep
    gcGraceMs: -1,
    ...(hold ? { hold } : {}),
  })
  const groupware = createGroupwareService({
    driver: parts.groupware,
    notifier,
    ...(hold ? { hold } : {}),
    // every matrix case adds a collection to one account
    limits: { maxCollections: 100_000 },
    ensureAccount: (account, signal) => store.ensureAccount(account, signal),
  })
  const files = parts.files
    ? createFilesService({
        driver: parts.files,
        blobs: parts.blobs,
        notifier,
        ensureAccount: (account, signal) => store.ensureAccount(account, signal),
      })
    : undefined
  const principals = fixtureResolver(Object.values(CAST))
  for (const account of ACCOUNTS) await store.ensureAccount(account)
  let n = 0
  const world: World = {
    store,
    groupware,
    files,
    principals,
    notifier,
    parts,
    now: Date.UTC(2026, 10, 30),
    sharing: createSharingService({
      store,
      groupware,
      ...(files ? { files: wrapFiles ? wrapFiles(files) : files } : {}),
      driver: groupwareSharingDriver({
        groupware: parts.groupware,
        index: parts.index,
        defaults: DEFAULT_GROUPWARE_DEFAULTS,
      }),
      principals,
      notifier,
      config: { freebusy: 'none', ...config },
      now: () => world.now,
      newId: () => `e${String(++n).padStart(6, '0')}`,
      ...(othersWrite && { othersWrite }),
    }),
    actor: (who) => world.sharing.actor(CAST[who].id),
    async close() {
      await store.close()
      await groupware.close()
      await files?.close()
      await notifier.close()
      await parts.index.close()
      await parts.destroy()
    },
  }
  return world
}
