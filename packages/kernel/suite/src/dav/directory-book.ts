import { createHash } from 'node:crypto'
import type { PrincipalId } from 'haraka/core'
import {
  type CollectionId,
  type Etag,
  GroupwareError,
  type GroupwareParser,
  type ObjectId,
  type StoredObject,
  type SyncToken,
} from '#groupware'
import type { GroupwareView, SharingPrincipal, VisibleCollection } from '#store'

/**
 * The company directory as a read-only address book `directory` in every user's address book home
 * (docs/reference/sharing.md §5.3): the individual, shared and group principals of the user's tenant, groups as
 * `KIND:group` with their members. The sync token is a digest of the cards, so a token that is not the current one asks
 * for a full sync (RFC 6578 valid-sync-token).
 */

export const DIRECTORY_BOOK = 'directory'
/** How long a tenant's book is reused: listing and parsing every principal per request is the cost it saves. */
export const DIRECTORY_BOOK_TTL = 60_000
const ID = '#directory' as CollectionId

/** A directory principal as the book shows it. */
export interface DirectoryEntry extends Pick<SharingPrincipal, 'id' | 'kind' | 'name' | 'displayName' | 'emails'> {
  readonly members?: readonly PrincipalId[]
}

const KINDS = new Set(['individual', 'shared', 'group'])

const vcardText = (s: string) => s.replace(/[\\,;]/g, (c) => `\\${c}`).replace(/\r?\n/g, '\\n')

/** RFC 6350 vCard 4.0 of one principal; members by address, else by `urn:x-haraka:principal:<id>`. */
export function directoryCard(e: DirectoryEntry, all: ReadonlyMap<PrincipalId, DirectoryEntry>): string {
  const lines = [
    'BEGIN:VCARD',
    'VERSION:4.0',
    `UID:urn:x-haraka:principal:${e.id}`,
    `FN:${vcardText(e.displayName ?? e.name)}`,
    ...(e.kind === 'group' ? ['KIND:group'] : []),
    `NICKNAME:${vcardText(e.name)}`,
    ...e.emails.map((m) => `EMAIL:${m}`),
    ...(e.members ?? []).map((id) => {
      const m = all.get(id)?.emails[0]
      return `MEMBER:${m ? `mailto:${m}` : `urn:x-haraka:principal:${id}`}`
    }),
    'END:VCARD',
    '',
  ]
  return lines.join('\r\n')
}

const encoder = new TextEncoder()
const digest = (s: string) => createHash('sha256').update(s).digest()

/** The directory book of a tenant: its collection and every principal's card. */
export interface DirectoryBook {
  readonly book: VisibleCollection
  readonly objects: readonly StoredObject[]
}

export function directoryBook(entries: readonly DirectoryEntry[], parser: GroupwareParser | undefined): DirectoryBook {
  const listed = entries.filter((e) => KINDS.has(e.kind))
  const byId = new Map(listed.map((e) => [e.id, e]))
  const cards = listed.map((e) => {
    const text = directoryCard(e, byId)
    return { e, text, etag: digest(text).toString('base64url').slice(0, 22) }
  })
  const syncToken = digest(cards.map((c) => c.etag).join()).readBigUInt64BE() >> 1n
  const objects = cards.map(({ e, text, etag }): StoredObject => {
    const name = `${encodeURIComponent(e.id)}.vcf`
    const data = encoder.encode(text)
    return {
      id: `${ID}/${e.id}` as ObjectId,
      collection: ID,
      name,
      etag: etag as Etag,
      scheduleTag: null,
      contentType: 'text/vcard; charset=utf-8',
      size: data.byteLength,
      modseq: syncToken as SyncToken,
      createdToken: 0n as SyncToken,
      data,
      ...(parser && { parsed: parser.parseObject('addressbook', data, name, { window: { start: 0, end: 0 } }) }),
    }
  })
  const book: VisibleCollection = {
    id: ID,
    kind: 'addressbook',
    role: null,
    name: DIRECTORY_BOOK,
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
    syncToken: syncToken as SyncToken,
    createdToken: 0n as SyncToken,
    myRights: 'lr',
    acl: null,
  }
  return { book, objects }
}

/**
 * The user's own view with the directory book in its address book home: the book answers reads; writes to it are
 * refused (`GW_FORBIDDEN`). `build` gives the tenant's book.
 */
export function directoryOverlay(view: GroupwareView, build: () => Promise<DirectoryBook>): GroupwareView {
  const readOnly = () => new GroupwareError('GW_FORBIDDEN', 'the directory address book is read-only')
  const refuseOn = (id: CollectionId) => {
    if (id === ID) throw readOnly()
  }
  return {
    ...view,
    async collections(kind, signal) {
      const real = await view.collections(kind, signal)
      if (kind !== 'addressbook' || real.some((c) => c.name === DIRECTORY_BOOK)) return real
      return [...real, (await build()).book]
    },
    async collection(id, signal) {
      return id === ID ? (await build()).book : view.collection(id, signal)
    },
    async collectionByName(kind, name, signal) {
      const real = await view.collectionByName(kind, name, signal)
      if (real || kind !== 'addressbook' || name !== DIRECTORY_BOOK) return real
      return (await build()).book
    },
    async *get(collection, names, fields, signal) {
      if (collection !== ID) {
        yield* view.get(collection, names, fields, signal)
        return
      }
      const { objects } = await build()
      const wanted = names && new Set(names)
      yield wanted === null ? objects : objects.filter((o) => wanted.has(o.name))
    },
    async changesSince(scope, since, limit, signal) {
      if (!('collection' in scope) || scope.collection !== ID) return view.changesSince(scope, since, limit, signal)
      const { book, objects } = await build()
      if (since !== null && since !== book.syncToken) return { status: 'expired', token: book.syncToken }
      return {
        status: 'ok',
        token: book.syncToken,
        more: false,
        collections: [],
        objects: (since === null ? objects : []).map((o) => ({
          id: o.id,
          collection: ID,
          name: o.name,
          modseq: o.modseq,
          createdToken: o.createdToken,
          removed: false,
        })),
      }
    },
    async updateCollection(id, patch, origin, signal) {
      refuseOn(id)
      return view.updateCollection(id, patch, origin, signal)
    },
    async deleteCollection(id, origin, signal) {
      refuseOn(id)
      return view.deleteCollection(id, origin, signal)
    },
    async put(collection, name, bytes, parsed, opts, signal) {
      refuseOn(collection)
      return view.put(collection, name, bytes, parsed, opts, signal)
    },
    async delete(collection, name, precondition, origin, signal) {
      refuseOn(collection)
      return view.delete(collection, name, precondition, origin, signal)
    },
    async move(from, name, to, toName, opts, signal) {
      refuseOn(from)
      refuseOn(to)
      return view.move(from, name, to, toName, opts, signal)
    },
  }
}

export const isDirectoryBook = (c: { readonly id: CollectionId } | null): boolean => c?.id === ID
