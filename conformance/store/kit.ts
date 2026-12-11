import type { AccountId, MailboxId } from 'haraka/core'
import {
  type AccountStore,
  type AppendInput,
  type BlobStore,
  type ChangeOrigin,
  type Flag,
  type MailStoreDriver,
  type StoreService,
  type StoreServiceOptions,
  createInProcessNotifier,
  createStoreService,
} from 'haraka-suite/store'
import { fixtureIndexer } from './fixture-index.ts'

/** What a driver under test hands the kit: one fresh, empty store per call. */
export interface StoreHarness {
  readonly name: string
  /** False for the in-memory driver: restart and crash sections are skipped. */
  readonly durable: boolean
  open(opts?: { readonly pageSize?: number }): Promise<StoreInstance>
  /** Stores at earlier schema versions holding `UPGRADE_DATASET`, for the upgrade section. */
  readonly fixtures?: readonly SchemaFixture[]
  /** The schema version `migrate` upgrades to. */
  readonly schemaVersion?: number
}

export interface StoreParts {
  readonly driver: MailStoreDriver
  readonly blobs: BlobStore
}

export interface StoreInstance extends StoreParts {
  /** Close everything and open the same data again: a clean restart. */
  restart(): Promise<StoreParts>
  destroy(): Promise<void>
}

export interface SchemaFixture {
  readonly version: number
  /** A store written by that version's frozen schema with `UPGRADE_DATASET` in account `upgrade`. */
  create(): Promise<StoreInstance>
}

export const ORIGIN: ChangeOrigin = { protocol: 'admin', session: null }
export const ALICE = 'alice' as AccountId

export function service(parts: StoreParts, extra: Partial<StoreServiceOptions> = {}): StoreService {
  return createStoreService({
    driver: parts.driver,
    blobs: parts.blobs,
    notifier: createInProcessNotifier(),
    indexer: fixtureIndexer(),
    ...extra,
  })
}

export function message(n: number | string, extra: Record<string, string> = {}, body = `body ${n}\r\n`): string {
  const headers = {
    From: `Sender ${n} <s${n}@example.com>`,
    To: 'alice@example.com',
    Subject: `message ${n}`,
    Date: 'Mon, 02 Mar 2026 10:00:00 +0000',
    'Message-ID': `<m${n}@example.com>`,
    ...extra,
  }
  return `${Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n')}\r\n\r\n${body}`
}

export async function putBlob(store: AccountStore, text: string | Uint8Array): Promise<AppendInput['blob']> {
  const w = store.blobWriter()
  const bytes = typeof text === 'string' ? Buffer.from(text) : text
  await w.write(bytes.subarray(0, Math.ceil(bytes.length / 2)))
  await w.write(bytes.subarray(Math.ceil(bytes.length / 2)))
  return w.commit()
}

export async function input(
  store: AccountStore,
  text: string,
  flags: readonly Flag[] = [],
  internalDate = Date.UTC(2026, 2, 2, 10),
): Promise<AppendInput> {
  return { blob: await putBlob(store, text), flags, internalDate }
}

export async function boxId(store: AccountStore, name: string): Promise<MailboxId> {
  const found = (await store.mailboxes()).find((m) => m.name === name)
  if (!found) throw new Error(`no mailbox ${name}`)
  return found.id
}

export async function collect<T>(it: AsyncIterable<readonly T[]>): Promise<T[]> {
  const out: T[] = []
  for await (const page of it) out.push(...page)
  return out
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks)
}
