import type { BlobId, Cancellable } from 'haraka/core'
import type { FilesView } from '#store'
import type { JmapAccount } from '../account.ts'
import { type ResolvedBlob, resolveBlob } from '../blob.ts'
import type { MethodContext } from '../dispatch.ts'
import { readAll } from '../mail/body.ts'

/** A blob a FileNode may point at: its stored id and size. */
export interface FileBlob {
  readonly id: BlobId
  readonly size: number
  /** The client named an upload of this account, which the node now references. */
  readonly upload: boolean
}

/**
 * The blob a `create` or `update` names (D22 §3.4, FILENODE.md §7.4): this account's upload, the blob of a file the
 * user can read here, an email blob, or `<message blob>:<partId>`, which is decoded into a new stored blob. Null when
 * the user may not reference it.
 */
export async function referenceBlob(
  account: JmapAccount,
  view: FilesView,
  blobId: string,
  ctx: Pick<MethodContext, 'signal'>,
): Promise<FileBlob | null> {
  const upload = account.uploads.get(blobId)
  if (upload && upload.expires >= account.now()) return { id: blobId as BlobId, size: upload.size, upload: true }
  const blob = await resolveBlob(account, blobId, ctx)
  if (!blob) return null
  if (!blobId.includes(':')) return { id: blobId as BlobId, size: blob.size, upload: false }
  return storeDecoded(account, view, blob, ctx.signal)
}

/** Writes a decoded message part as a blob of its own: the part has no stored offsets a node could point at. */
async function storeDecoded(
  account: JmapAccount,
  view: FilesView,
  blob: ResolvedBlob,
  signal?: Cancellable,
): Promise<FileBlob> {
  const writer = account.hasMail ? account.store.blobWriter(signal) : view.blobWriter(signal)
  try {
    await writer.write(new Uint8Array(await readAll(await blob.open(signal))))
  } catch (err) {
    await writer.abort()
    throw err
  }
  const stored = await writer.commit(signal)
  return { id: stored.id, size: stored.size, upload: false }
}
