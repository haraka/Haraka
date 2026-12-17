import type { AccountId, Cancellable } from 'haraka/core'
import { StoreError, type StoreService } from '#store'
import { METADATA_ROOT } from '../jmap/account.ts'
import { type BookingPage, PAGE_DEFAULTS } from './model.ts'

/** The JMAP type the pages are kept as, in the owner's account metadata (`JmapAccount.objects`). */
export const PAGE_TYPE = 'BookingPage'

export const pageEntry = (id: string) => `${METADATA_ROOT}/${PAGE_TYPE.toLowerCase()}/${id}`

/** A stored page as the engine reads it; properties added later read as their defaults. */
export function toPage(o: Readonly<Record<string, unknown>>): BookingPage {
  const page: Record<string, unknown> = { id: o.id }
  for (const [k, v] of Object.entries(PAGE_DEFAULTS)) page[k] = o[k] ?? v
  return page as unknown as BookingPage
}

/** One page of `account`, read straight from its metadata; null when it or the account is gone. */
export async function readPage(
  store: StoreService,
  account: AccountId,
  id: string,
  signal?: Cancellable,
): Promise<BookingPage | null> {
  const opened = await store.open(account, signal).catch((err) => {
    if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return null
    throw err
  })
  if (!opened) return null
  try {
    const [entry] = await opened.getMetadata(null, [pageEntry(id)], { depth: 0 }, signal)
    if (!entry?.value) return null
    const o = JSON.parse(Buffer.from(entry.value).toString('utf8')) as Record<string, unknown>
    return o.destroyed ? null : toPage(o)
  } finally {
    await opened.close()
  }
}
