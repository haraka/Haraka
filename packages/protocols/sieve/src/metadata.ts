import type { Cancellable } from 'haraka/core'
import { type AccountStore, type MailboxInfo, StoreError } from 'haraka-suite/store'

const dec = new TextDecoder()

/** Server-internal metadata keys that Sieve scripts must never read (RFC 4467 §10 URLAUTH keys, internal state). */
export function isHiddenMetadataKey(annotation: string): boolean {
  const lower = annotation.toLowerCase()
  return lower === '/private/vendor/haraka' || lower.startsWith('/private/vendor/haraka/')
}

/**
 * Reads one RFC 5490 §4 metadata annotation from an `AccountStore` (or actor-scoped `MailView`),
 * hiding server-internal `/private/vendor/haraka/*` keys and returning null on invalid names or missing entries.
 */
export async function readSieveMetadata(
  store: AccountStore,
  boxes: readonly MailboxInfo[] | null,
  mailbox: string | null,
  annotation: string,
  signal?: Cancellable,
): Promise<string | null> {
  if (isHiddenMetadataKey(annotation)) return null
  let mailboxId: MailboxInfo['id'] | null = null
  if (mailbox !== null) {
    const list = boxes ?? (await store.mailboxes(signal))
    const found = list.find((b) =>
      mailbox.toUpperCase() === 'INBOX' ? b.name.toUpperCase() === 'INBOX' : b.name === mailbox,
    )
    if (!found) return null
    mailboxId = found.id
  }
  try {
    const entries = await store.getMetadata(mailboxId, [annotation], { depth: 0 }, signal)
    const lower = annotation.toLowerCase()
    const hit = entries.find((e) => e.name.toLowerCase() === lower && !isHiddenMetadataKey(e.name))
    return hit?.value ? dec.decode(hit.value) : null
  } catch (err) {
    if (
      err instanceof StoreError &&
      (err.code === 'STORE_CANNOT' || err.code === 'STORE_NO_MAILBOX' || err.code === 'STORE_NO_PERMISSION')
    )
      return null
    throw err
  }
}
