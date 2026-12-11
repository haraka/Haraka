import type { AccountId, BlobId, Cancellable } from 'haraka/core'
import type { CollectionKind } from 'haraka-suite/groupware'
import type { GroupwareDriver, StoreService } from 'haraka-suite/store'
import { type ArchiveStore, listAll, segment, writeJson } from './archive.ts'
import { heldPrefix, readAll } from './hold.ts'
import type { ExportRecord } from './model.ts'
import type { RetentionState } from './state.ts'

export interface ExportOptions {
  readonly store: StoreService
  readonly groupware?: GroupwareDriver
  readonly archive: ArchiveStore
  readonly state: RetentionState
  readonly now: () => number
}

const KINDS: readonly CollectionKind[] = ['calendar', 'addressbook']
const ALL = { ranges: [[1, 0xffff_ffff]] } as const

export const exportBase = (id: string) => `exports/${segment(id)}`

/**
 * Offboarding: every message of the account as `.eml`, its calendars and contacts as `.ics`/`.vcf`, and the copies
 * a legal hold kept, under `exports/<id>/` with a `manifest.json` that names each file's mailbox, flags and dates.
 * Reads only: the account is unchanged.
 */
export async function exportAccount(
  o: ExportOptions,
  start: ExportRecord,
  signal?: Cancellable,
): Promise<ExportRecord> {
  const base = exportBase(start.id)
  let rec = start
  const progress = async (patch: Partial<ExportRecord>) => {
    rec = { ...rec, ...patch, updatedAt: o.now() }
    await o.state.putExport(rec, signal)
  }
  const mailboxes: object[] = []
  const objects: object[] = []
  const held: string[] = []
  try {
    const store = await o.store.open(start.account, signal)
    try {
      for (const mb of await store.mailboxes(signal)) {
        const messages: object[] = []
        for await (const page of store.fetchMeta(
          mb.id,
          ALL,
          ['flags', 'internalDate', 'size', 'blob', 'ids'],
          {},
          signal,
        ))
          for (const m of page) {
            const file = `${base}/mail/${segment(mb.id)}/${mb.uidValidity}-${m.uid}.eml`
            const bytes = await readAll(
              await store.openPart({ blob: m.blob as BlobId, start: 0, end: m.size as number }, signal),
            )
            await o.archive.put(file, bytes, signal)
            messages.push({
              file,
              uid: m.uid,
              emailId: m.emailId,
              flags: m.flags,
              internalDate: m.internalDate,
              size: m.size,
            })
            rec = { ...rec, messages: rec.messages + 1, bytes: rec.bytes + bytes.byteLength }
          }
        mailboxes.push({ id: mb.id, name: mb.name, specialUse: mb.specialUse, uidValidity: mb.uidValidity, messages })
        await progress({})
      }
    } finally {
      await store.close()
    }
    if (o.groupware && (await hasGroupware(o.groupware, start.account, signal))) {
      const g = await o.groupware.open(start.account, null, signal)
      for (const kind of KINDS)
        for (const c of await g.collections(kind, signal))
          for await (const page of g.get(c.id, null, { data: true }, signal))
            for (const obj of page) {
              const file = `${base}/${kind}/${segment(c.name)}/${segment(obj.name)}`
              await o.archive.put(file, obj.data as Uint8Array, signal)
              objects.push({
                file,
                kind,
                collection: c.name,
                displayName: c.displayName,
                name: obj.name,
                contentType: obj.contentType,
              })
              rec = { ...rec, objects: rec.objects + 1, bytes: rec.bytes + obj.size }
            }
      await progress({})
    }
    const prefix = heldPrefix(start.account)
    for (const key of await listAll(o.archive, prefix, signal)) {
      const bytes = (await o.archive.get(key, signal)) as Uint8Array
      const file = `${base}/held/${key.slice(prefix.length)}`
      await o.archive.put(file, bytes, signal)
      held.push(file)
    }
    await writeJson(
      o.archive,
      `${base}/manifest.json`,
      {
        export: start.id,
        principal: start.principal,
        name: start.name,
        account: start.account,
        at: start.createdAt,
        mailboxes,
        objects,
        held,
      },
      signal,
    )
    await progress({ status: 'done', held: held.filter((f) => f.endsWith('.json')).length })
  } catch (err) {
    await progress({ status: 'failed', error: (err as Error).message })
  }
  return rec
}

async function hasGroupware(g: GroupwareDriver, account: AccountId, signal?: Cancellable) {
  for await (const page of g.accounts(signal)) if (page.includes(account)) return true
  return false
}
