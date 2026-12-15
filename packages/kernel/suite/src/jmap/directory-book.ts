import type { Cancellable, TenantId } from 'haraka/core'
import { type DirectoryEntry, directoryCard } from '#dav'
import {
  type CollectionId,
  type Etag,
  GroupwareError,
  type GroupwareParser,
  type GroupwareStore,
  type ObjectId,
  type QueryHit,
  type StoredObject,
  type SyncToken,
} from '#groupware'
import type { VisibleCollection } from '#store'
import { createHash } from 'node:crypto'

/** Where the company directory comes from: `store.ini [sharing] directory_book` and the tenant's principals. */
export interface DirectoryBookSource {
  enabled(): boolean
  list(tenant: TenantId | null, signal?: Cancellable): Promise<readonly DirectoryEntry[]>
}

export const DIRECTORY_BOOK_ID = 'directory' as CollectionId

/** The directory is read again at most this often per account (it has no change log). */
const TTL_MS = 60_000
const KINDS = new Set(['individual', 'shared', 'group'])
const encoder = new TextEncoder()

/** JMAP Ids are `[A-Za-z0-9_-]`: a card's id is `D` + base64url of the principal id. */
const cardId = (id: string) => `D${Buffer.from(id, 'utf8').toString('base64url')}` as ObjectId

type Built = { book: VisibleCollection; objects: readonly StoredObject[] }

/**
 * The company directory as a read-only address book `directory` in the user's own account (as CardDAV serves
 * it, `haraka-suite/dav` `directoryCard`): the individual, shared and group principals of the user's tenant, groups with
 * their members. Reads (AddressBook/get, ContactCard/get and /query, address lookups) see it; writes are refused
 * (`forbidden`); `/changes` does not report it, as the directory keeps no change log. Each tenant's book is read and
 * parsed once per TTL for all of its users; the returned function lays it over one user's store.
 */
export function directoryBooks(
  source: DirectoryBookSource,
  parser: GroupwareParser,
  now: () => number,
): (store: GroupwareStore, tenant: TenantId | null) => GroupwareStore {
  const built = new Map<TenantId | null, { at: number; book: Promise<Built> }>()
  const buildFor = (tenant: TenantId | null): Promise<Built> => {
    const cached = built.get(tenant)
    if (cached && now() - cached.at <= TTL_MS) return cached.book
    // shared by every user of the tenant, so no one request's signal may cancel it
    const book = source.list(tenant).then((entries) => {
      const listed = entries.filter((e) => KINDS.has(e.kind))
      const byId = new Map(listed.map((e) => [e.id, e]))
      const texts = listed.map((e) => ({ e, text: directoryCard(e, byId) }))
      const token =
        createHash('sha256')
          .update(texts.map((t) => t.text).join())
          .digest()
          .readBigUInt64BE() >> 1n
      const objects = texts.map(({ e, text }): StoredObject => {
        const name = `${encodeURIComponent(e.id)}.vcf`
        const data = encoder.encode(text)
        return {
          id: cardId(e.id),
          collection: DIRECTORY_BOOK_ID,
          name,
          etag: createHash('sha256').update(text).digest('base64url').slice(0, 22) as Etag,
          scheduleTag: null,
          contentType: 'text/vcard; charset=utf-8',
          size: data.byteLength,
          modseq: token as SyncToken,
          createdToken: 0n as SyncToken,
          data,
          parsed: parser.parseObject('addressbook', data, name, { window: { start: 0, end: 0 } }),
        }
      })
      const collection: VisibleCollection = {
        id: DIRECTORY_BOOK_ID,
        kind: 'addressbook',
        role: null,
        name: 'directory',
        displayName: 'Directory',
        description: null,
        color: null,
        sortOrder: 0,
        isSubscribed: true,
        isVisible: true,
        timeZone: null,
        components: [],
        includeInAvailability: 'none',
        defaultAlertsWithTime: null,
        defaultAlertsWithoutTime: null,
        deadProperties: {},
        syncToken: token as SyncToken,
        createdToken: 0n as SyncToken,
        myRights: 'lr',
        acl: null,
      }
      return { book: collection, objects }
    })
    built.set(tenant, { at: now(), book })
    book.catch(() => {
      if (built.get(tenant)?.book === book) built.delete(tenant)
    })
    return book
  }
  return (store, tenant) => {
    const build = () => buildFor(tenant)
    const on = () => source.enabled()
    const refuse = (id: CollectionId) => {
      if (id === DIRECTORY_BOOK_ID) throw new GroupwareError('GW_FORBIDDEN', 'the directory address book is read-only')
    }
    return {
      ...store,
      async collections(kind, signal) {
        const real = await store.collections(kind, signal)
        return kind === 'addressbook' && on() ? [...real, (await build()).book] : real
      },
      async collection(id, signal) {
        return id === DIRECTORY_BOOK_ID && on() ? (await build()).book : store.collection(id, signal)
      },
      async *get(collection, names, fields, signal) {
        if (collection !== DIRECTORY_BOOK_ID || !on()) {
          yield* store.get(collection, names, fields, signal)
          return
        }
        const { objects } = await build()
        yield names === null ? objects : objects.filter((o) => names.includes(o.name))
      },
      async getById(ids, fields, signal) {
        const mine = ids.filter((id) => !id.startsWith('D'))
        const found = await store.getById(mine, fields, signal)
        if (mine.length === ids.length || !on()) return found
        const wanted = new Set(ids)
        return [...found, ...(await build()).objects.filter((o) => wanted.has(o.id))]
      },
      async *query(q, fields, signal) {
        yield* store.query(q, fields, signal)
        const inScope =
          q.kind === 'addressbook' && (q.collections === null || q.collections.includes(DIRECTORY_BOOK_ID))
        // address and uid lookups (autosave, iMIP sender checks) find colleagues; other filters run on the JMAP side
        if (!inScope || !on() || (q.email === undefined && q.uid === undefined)) return
        const hits = (await build()).objects.filter((o) => {
          const card = o.parsed?.kind === 'addressbook' ? o.parsed : null
          return (
            card !== null &&
            (q.uid === undefined || card.index.uid === q.uid) &&
            (q.email === undefined || card.index.emails.includes(q.email))
          )
        })
        if (hits.length) yield hits.map((o): QueryHit => ({ ...o, exact: true }))
      },
      async updateCollection(id, patch, origin, signal) {
        refuse(id)
        return store.updateCollection(id, patch, origin, signal)
      },
      async deleteCollection(id, origin, signal) {
        refuse(id)
        return store.deleteCollection(id, origin, signal)
      },
      async put(collection, name, bytes, parsed, opts, signal) {
        refuse(collection)
        return store.put(collection, name, bytes, parsed, opts, signal)
      },
      async delete(collection, name, precondition, origin, signal) {
        refuse(collection)
        return store.delete(collection, name, precondition, origin, signal)
      },
      async move(from, name, to, toName, opts, signal) {
        refuse(from)
        refuse(to)
        return store.move(from, name, to, toName, opts, signal)
      },
    }
  }
}
