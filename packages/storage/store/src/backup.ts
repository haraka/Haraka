import type { AccountId, BlobId, Cancellable, MessageId, ThreadId } from '@haraka/core'
import type { MessageIndexer } from '@haraka/message-index'
import type { BlobStore } from './blob.ts'
import type { MailStoreDriver, NewMessage } from './driver.ts'
import type { AclEntry, Flag, SpecialUse } from './model.ts'
import { ancestorNames } from './names.ts'

/**
 * A driver-neutral account dump: what `haraka store backup` writes next to the blob ids, and what restore reads into
 * any driver. UIDs and MODSEQs are not kept: restored mailboxes get new UIDVALIDITYs, so clients resync (contract 1).
 * EMAILID and THREADID are kept.
 */
export interface AccountDump {
  readonly version: 1
  readonly account: AccountId
  readonly subscriptions: readonly string[]
  readonly metadata: readonly { readonly name: string; readonly value: string }[]
  readonly mailboxes: readonly {
    readonly name: string
    readonly specialUse: readonly SpecialUse[]
    readonly acl: readonly AclEntry[]
    readonly metadata: readonly { readonly name: string; readonly value: string }[]
    readonly messages: readonly {
      readonly emailId: MessageId
      readonly threadId: ThreadId
      readonly blob: BlobId
      readonly flags: readonly Flag[]
      readonly internalDate: number
    }[]
  }[]
}

const ALL = ['/private', '/shared']
const b64 = (v: Uint8Array) => Buffer.from(v).toString('base64')

export async function backupAccount(
  driver: MailStoreDriver,
  account: AccountId,
  signal?: Cancellable,
): Promise<AccountDump> {
  const d = await driver.open(account, signal)
  try {
    const mailboxes: AccountDump['mailboxes'][number][] = []
    for (const mb of await d.mailboxes(signal)) {
      const messages: AccountDump['mailboxes'][number]['messages'][number][] = []
      for await (const page of d.meta(
        mb.id,
        { ranges: [[1, 0xffff_ffff]] },
        ['ids', 'blob', 'flags', 'internalDate'],
        signal,
      ))
        for (const m of page)
          messages.push({
            emailId: m.emailId as MessageId,
            threadId: m.threadId as ThreadId,
            blob: m.blob as BlobId,
            flags: m.flags as Flag[],
            internalDate: m.internalDate as number,
          })
      const metadata = await d.getMetadata(mb.id, ALL, { depth: 'infinity' }, signal)
      mailboxes.push({
        name: mb.name,
        specialUse: mb.specialUse,
        acl: await d.getAcl(mb.id, signal),
        metadata: metadata.map((e) => ({ name: e.name, value: b64(e.value as Uint8Array) })),
        messages,
      })
    }
    const metadata = await d.getMetadata(null, ALL, { depth: 'infinity' }, signal)
    return {
      version: 1,
      account,
      subscriptions: await d.subscriptions(signal),
      metadata: metadata.map((e) => ({ name: e.name, value: b64(e.value as Uint8Array) })),
      mailboxes,
    }
  } finally {
    await d.close()
  }
}

/**
 * Restores a dump into a new account. The blobs must already be in `blobs` (copied by the caller); each message's
 * index is rebuilt from its bytes, so a dump survives a message-index schema change.
 */
export async function restoreAccount(
  driver: MailStoreDriver,
  blobs: BlobStore,
  indexer: Pick<MessageIndexer, 'builder'>,
  dump: AccountDump,
  opts: { readonly account?: AccountId; readonly pageSize?: number } = {},
  signal?: Cancellable,
): Promise<void> {
  const account = opts.account ?? dump.account
  const names = new Set(dump.mailboxes.map((m) => m.name))
  const ordered = dump.mailboxes.toSorted((a, b) => ancestorNames(a.name).length - ancestorNames(b.name).length)
  if (ordered.some((m) => ancestorNames(m.name).some((p) => !names.has(p))))
    throw new Error('dump has a mailbox without its parent')
  await driver.createAccount(
    account,
    { mailboxes: ordered.map((m) => ({ name: m.name, specialUse: m.specialUse })) },
    signal,
  )
  const d = await driver.open(account, signal)
  try {
    for (const name of await d.subscriptions(signal))
      if (!dump.subscriptions.includes(name)) await d.setSubscribed(name, false, signal)
    for (const name of dump.subscriptions) await d.setSubscribed(name, true, signal)
    const byName = new Map((await d.mailboxes(signal)).map((m) => [m.name, m.id]))
    const fromB64 = (v: string) => Buffer.from(v, 'base64')
    if (dump.metadata.length)
      await d.setMetadata(
        null,
        dump.metadata.map((e) => ({ name: e.name, value: fromB64(e.value) })),
        signal,
      )
    for (const mb of ordered) {
      const id = byName.get(mb.name) as NonNullable<ReturnType<typeof byName.get>>
      for (const entry of mb.acl) await d.setAcl(id, entry, signal)
      if (mb.metadata.length)
        await d.setMetadata(
          id,
          mb.metadata.map((e) => ({ name: e.name, value: fromB64(e.value) })),
          signal,
        )
      const size = opts.pageSize ?? 100
      for (let i = 0; i < mb.messages.length; i += size) {
        const page: NewMessage[] = []
        for (const m of mb.messages.slice(i, i + size)) {
          const builder = indexer.builder()
          for await (const chunk of await blobs.get(m.blob, undefined, signal)) builder.push(chunk)
          page.push({
            blob: m.blob,
            index: builder.end({ blob: m.blob, internalDate: m.internalDate }),
            flags: m.flags,
            internalDate: m.internalDate,
            emailId: m.emailId,
            threadId: m.threadId,
          })
        }
        await d.append(id, page, signal)
      }
    }
  } finally {
    await d.close()
  }
}
