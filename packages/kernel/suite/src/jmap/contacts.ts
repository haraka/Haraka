import { randomUUID } from 'node:crypto'
import { type Cancellable, hasRights } from 'haraka/core'
import {
  type Collection,
  type CollectionId,
  type GroupwareOrigin,
  type GroupwareStore,
  type ObjectId,
  type ParsedCard,
  type StoredObject,
  vcardCodec,
} from '#groupware'
import type { Card } from '#groupware'
import type { VisibleCollection } from '#store'
import { type Args, isObject, optBool, optInt, optObject, optStr, optStrList, optUint, str } from './args.ts'
import { type JmapAccount, METADATA_ROOT } from './account.ts'
import { resolveBlob } from './blob.ts'
import {
  type Groupware,
  groupwareOf,
  gwChanges,
  gwState,
  gwTry,
  parseGwState,
  visibleCollections,
} from './calendars/gw.ts'
import type { MethodContext, MethodSpec } from './dispatch.ts'
import {
  isView,
  myRightsOf,
  normalisedShareWith,
  patchedShareWith,
  rightsOn,
  shareWithChanges,
  shareWithOf,
  writeCollectionShares,
} from './share.ts'
import { invalidProperties, MethodError, SetError } from './errors.ts'
import { readAll } from './mail/body.ts'
import { utcDate } from './mail/headers.ts'
import { CAP } from './protocol.ts'
import {
  type AccountResolver,
  applyPatch,
  changesArgs,
  checkState,
  getArgs,
  patchedProperties,
  pick,
  SetResult,
  setArgs,
} from './standard.ts'

export const ADDRESS_BOOK_PROPERTIES = [
  'id',
  'name',
  'description',
  'sortOrder',
  'isDefault',
  'isSubscribed',
  'shareWith',
  'myRights',
]

const VCARD_TYPE = 'text/vcard; charset=utf-8'

/** A ContactCard as JMAP shows it: the stored vCard's JSContact view plus `id` and `addressBookIds`. */
type CardJson = Record<string, unknown> & { readonly id: string }

/** The validated AddressBook properties a client may set (RFC 9610 §2). */
function book(o: Readonly<Record<string, unknown>>): {
  name: string
  description: string | null
  sortOrder: number
  isSubscribed: boolean
} {
  const bad: string[] = []
  if (typeof o.name !== 'string' || !o.name || Buffer.byteLength(o.name) > 255) bad.push('name')
  if (o.description !== undefined && o.description !== null && typeof o.description !== 'string')
    bad.push('description')
  const sortOrder = o.sortOrder ?? 0
  if (!Number.isSafeInteger(sortOrder) || (sortOrder as number) < 0 || (sortOrder as number) >= 2 ** 31)
    bad.push('sortOrder')
  if (o.isSubscribed !== undefined && typeof o.isSubscribed !== 'boolean') bad.push('isSubscribed')
  for (const k of Object.keys(o)) if (!ADDRESS_BOOK_PROPERTIES.includes(k)) bad.push(k)
  if (bad.length) throw invalidProperties(bad)
  return {
    name: o.name as string,
    description: (o.description as string | null | undefined) ?? null,
    sortOrder: sortOrder as number,
    isSubscribed: (o.isSubscribed as boolean | undefined) ?? true,
  }
}

/** RFC 9610 §2: `myRights` from the RFC 4314 letters; `shareWith` for holders of `a` only. */
function bookOf(c: Collection): Record<string, unknown> {
  return {
    id: c.id,
    name: c.displayName,
    description: c.description,
    sortOrder: c.sortOrder,
    isDefault: c.role === 'default',
    isSubscribed: c.isSubscribed,
    shareWith: shareWithOf('addressbook', 'acl' in c ? (c as VisibleCollection).acl : null),
    myRights: myRightsOf('addressbook', rightsOn(c)),
  }
}

/** The JSContact Card properties checked here (RFC 9553 §2); others are kept as the client sent them. */
const CARD_KINDS = ['individual', 'group', 'org', 'location', 'device', 'application']

const isStringMap = (v: unknown, value: (x: unknown) => boolean) => isObject(v) && Object.values(v).every(value)

/**
 * A JSContact Card for storage: `@type` Card, `version` 2.0 (RFC 9982; 1.0 is accepted), a `uid` (a
 * `urn:uuid:` one when absent), `created` kept, `updated` set to now. Structure is checked for the properties JMAP
 * filters and sorts on.
 */
export function card(
  o: Readonly<Record<string, unknown>>,
  now: number,
  previous?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const bad: string[] = []
  if (o['@type'] !== undefined && o['@type'] !== 'Card') bad.push('@type')
  if (o.version !== undefined && o.version !== '1.0' && o.version !== '2.0') bad.push('version')
  if (o.uid !== undefined && (typeof o.uid !== 'string' || !o.uid)) bad.push('uid')
  if (o.kind !== undefined && !CARD_KINDS.includes(o.kind as string) && !/^[a-z0-9-]+:/.test(String(o.kind)))
    bad.push('kind')
  if (o.members !== undefined && !isStringMap(o.members, (x) => x === true)) bad.push('members')
  if (
    o.name !== undefined &&
    (!isObject(o.name) || (o.name.components !== undefined && !Array.isArray(o.name.components)))
  )
    bad.push('name')
  if (o.emails !== undefined && !isStringMap(o.emails, (e) => isObject(e) && typeof e.address === 'string'))
    bad.push('emails')
  if (o.phones !== undefined && !isStringMap(o.phones, (p) => isObject(p) && typeof p.number === 'string'))
    bad.push('phones')
  for (const k of ['nicknames', 'organizations', 'addresses', 'notes', 'onlineServices', 'media'])
    if (o[k] !== undefined && !isStringMap(o[k], isObject)) bad.push(k)
  if (bad.length) throw invalidProperties(bad)
  const stamp = utcDate(now)
  return {
    ...o,
    '@type': 'Card',
    version: '2.0',
    uid: o.uid ?? previous?.uid ?? `urn:uuid:${randomUUID()}`,
    created: previous?.created ?? o.created ?? stamp,
    updated: stamp,
  }
}

const text = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : '')
const values = (v: unknown): Record<string, unknown>[] =>
  isObject(v) ? (Object.values(v) as Record<string, unknown>[]) : []

/** RFC 9610 §3.3.1 terms: phrases in quotes, otherwise whitespace-separated tokens that must all occur. */
export function terms(query: string): string[] {
  const out: string[] = []
  for (const m of query.matchAll(/"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\S+)/g))
    out.push((m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(["'\\])/g, '$1').toLowerCase())
  return out.filter(Boolean)
}

const components = (name: unknown, kind?: string) =>
  (isObject(name) && Array.isArray(name.components) ? (name.components as Record<string, unknown>[]) : []).filter(
    (c) => kind === undefined || c.kind === kind,
  )

/** The searchable text of each RFC 9610 §3.3.1 string condition. */
function fields(c: Readonly<Record<string, unknown>>): Record<string, string[]> {
  const name = [...components(c.name).map((x) => text(x.value)), text(isObject(c.name) ? c.name.full : '')]
  const out: Record<string, string[]> = {
    name,
    'name/given': components(c.name, 'given').map((x) => text(x.value)),
    'name/surname': components(c.name, 'surname').map((x) => text(x.value)),
    'name/surname2': components(c.name, 'surname2').map((x) => text(x.value)),
    nickname: values(c.nicknames).map((x) => text(x.name)),
    organization: values(c.organizations).map((x) => text(x.name)),
    email: values(c.emails).flatMap((x) => [text(x.address), text(x.label)]),
    phone: values(c.phones).flatMap((x) => [text(x.number), text(x.label)]),
    onlineService: values(c.onlineServices).flatMap((x) => [text(x.service), text(x.uri), text(x.user), text(x.label)]),
    address: values(c.addresses).flatMap((x) => [...components(x).map((y) => text(y.value)), text(x.full)]),
    note: values(c.notes).map((x) => text(x.note)),
  }
  out.text = Object.values(out).flat()
  return out
}

const STRING_CONDITIONS = [
  'text',
  'name',
  'name/given',
  'name/surname',
  'name/surname2',
  'nickname',
  'organization',
  'email',
  'phone',
  'onlineService',
  'address',
  'note',
]
const CONDITIONS = new Set([
  'inAddressBook',
  'uid',
  'hasMember',
  'kind',
  'createdBefore',
  'createdAfter',
  'updatedBefore',
  'updatedAfter',
  ...STRING_CONDITIONS,
])

function matches(c: CardJson, f: Readonly<Record<string, unknown>>, f2: Record<string, string[]>): boolean {
  if ('operator' in f) {
    const conds = f.conditions as Record<string, unknown>[]
    if (f.operator === 'AND') return conds.every((x) => matches(c, x, f2))
    if (f.operator === 'OR') return conds.some((x) => matches(c, x, f2))
    return !conds.some((x) => matches(c, x, f2))
  }
  for (const [k, v] of Object.entries(f)) {
    const ok = (() => {
      switch (k) {
        case 'inAddressBook':
          return isObject(c.addressBookIds) && c.addressBookIds[v as string] === true
        case 'uid':
          return c.uid === v
        case 'hasMember':
          return isObject(c.members) && c.members[v as string] === true
        case 'kind':
          return (c.kind ?? 'individual') === v
        case 'createdBefore':
          return String(c.created) < String(v)
        case 'createdAfter':
          return String(c.created) >= String(v)
        case 'updatedBefore':
          return String(c.updated) < String(v)
        case 'updatedAfter':
          return String(c.updated) >= String(v)
        default: {
          const haystack = f2[k] as string[]
          return terms(String(v)).every((t) => haystack.some((h) => h.includes(t)))
        }
      }
    })()
    if (!ok) return false
  }
  return true
}

function validate(f: Readonly<Record<string, unknown>>): void {
  if ('operator' in f) {
    if (!['AND', 'OR', 'NOT'].includes(f.operator as string))
      throw new MethodError('unsupportedFilter', `operator ${String(f.operator)}`)
    if (!Array.isArray(f.conditions) || !f.conditions.every(isObject))
      throw new MethodError('invalidArguments', 'conditions must be a list of filters')
    for (const c of f.conditions as Record<string, unknown>[]) validate(c)
    return
  }
  for (const [k, v] of Object.entries(f)) {
    if (!CONDITIONS.has(k)) throw new MethodError('unsupportedFilter', `unknown condition ${k}`)
    if (typeof v !== 'string') throw new MethodError('invalidArguments', `${k} must be a string`)
  }
}

const SORTS = ['created', 'updated', 'name/given', 'name/surname', 'name/surname2']

function sortValue(c: CardJson, property: string): string {
  if (property === 'created' || property === 'updated') return String(c[property] ?? '')
  return text(components(c.name, property.slice(5))[0]?.value)
}

/** The card a stored vCard shows over JMAP. */
const cardJson = (o: StoredObject): CardJson => ({
  ...((o.parsed as ParsedCard).card as unknown as Record<string, unknown>),
  id: o.id,
  addressBookIds: { [o.collection]: true },
})

const isCard = (o: StoredObject) => o.parsed?.kind === 'addressbook'

async function allCards(store: GroupwareStore, signal?: Cancellable): Promise<CardJson[]> {
  const out: CardJson[] = []
  for (const c of await visibleCollections(store, 'addressbook', signal))
    for await (const page of store.get(c.id, null, { parsed: true }, signal))
      for (const o of page) out.push(cardJson(o))
  return out
}

/** Writes a JSContact card as vCard 4.0 (CardDAV clients read the same bytes) under `name` in `book`. */
async function putCard(
  gw: Groupware,
  store: GroupwareStore,
  target: { book: CollectionId; name: string },
  value: Readonly<Record<string, unknown>>,
  opts: { precondition: Parameters<GroupwareStore['put']>[4]['precondition']; origin: GroupwareOrigin; now: number },
  signal?: Cancellable,
) {
  const { id: _id, addressBookIds: _b, ...jscontact } = value
  const bytes = vcardCodec.serialize(vcardCodec.fromJSContact(jscontact as unknown as Card, '4.0'))
  const parsed = gw.parseCard(bytes, target.name, opts.now)
  return store.put(
    target.book,
    target.name,
    bytes,
    parsed,
    { precondition: opts.precondition, contentType: VCARD_TYPE, origin: opts.origin },
    signal,
  )
}

/** Cards with this address (the index holds lower-cased e-mail addresses). */
async function hasAddress(store: GroupwareStore, email: string, signal?: Cancellable): Promise<boolean> {
  for await (const page of store.query({ kind: 'addressbook', collections: null, email }, {}, signal))
    if (page.length) return true
  return false
}

async function byUid(store: GroupwareStore, uid: string, signal?: Cancellable): Promise<ObjectId | null> {
  for await (const page of store.query({ kind: 'addressbook', collections: null, uid }, {}, signal))
    if (page[0]) return page[0].id
  return null
}

const AUTOSAVED = 'autosaved'

/**
 * Fastmail-style "Autosaved" address book: recipients the user sends to become cards there unless some
 * card already has the address, so compose autocomplete finds them. The book is created on first use, not default.
 */
export async function autosaveRecipients(
  account: JmapAccount,
  recipients: readonly { readonly name: string | null; readonly email: string }[],
  signal?: Cancellable,
): Promise<void> {
  const gw = groupwareOf(account)
  if (!gw) return
  const store = await gw.store(account, signal)
  const fresh = new Map<string, string | null>()
  for (const r of recipients) {
    const email = r.email.toLowerCase()
    if (!fresh.has(email) && !(await hasAddress(store, email, signal))) fresh.set(email, r.name)
  }
  if (!fresh.size) return
  const origin: GroupwareOrigin = { via: 'jmap', session: null, principal: account.owner.principalId ?? null }
  let target = await store.collectionByName('addressbook', AUTOSAVED, signal)
  if (!target)
    target = await store
      .createCollection(
        { kind: 'addressbook', name: AUTOSAVED, displayName: 'Autosaved', sortOrder: 1 },
        origin,
        signal,
      )
      .catch(async (err) => {
        // another submission created it first
        const again = await store.collectionByName('addressbook', AUTOSAVED, signal)
        if (!again) throw err
        return again
      })
  const now = account.now()
  for (const [email, name] of fresh)
    await putCard(
      gw,
      store,
      { book: target.id, name: `${randomUUID()}.vcf` },
      card({ ...(name ? { name: { full: name } } : {}), emails: { e1: { address: email } } }, now),
      { precondition: { type: 'absent' }, origin, now },
      signal,
    )
}

/**
 * The metadata-backed AddressBooks and ContactCards of earlier versions move into the groupware store, origin
 * `import`. The old default book's settings go to the store's default address book; other books become collections
 * named `jmap-<old id>`, each card `<old id>.vcf` in its first book. Writes overwrite, and the metadata is removed
 * last, so a run cut short repeats cleanly.
 */
export async function migrateMetadataContacts(
  account: JmapAccount,
  store: GroupwareStore,
  gw: Groupware,
  signal?: Cancellable,
): Promise<number> {
  const books = await account.objects('AddressBook', signal)
  const cards = await account.objects('ContactCard', signal)
  if (!books.size && !cards.size) return 0
  const origin: GroupwareOrigin = { via: 'import', session: null, principal: account.owner.principalId ?? null }
  const existing = await store.collections('addressbook', signal)
  const fallback = existing.find((c) => c.role === 'default') ?? existing[0]
  const target = new Map<string, CollectionId>()
  for (const b of books.values()) {
    if (b.destroyed) continue
    const settings = {
      displayName: String(b.name),
      description: (b.description as string | null) ?? null,
      sortOrder: Number(b.sortOrder ?? 0),
      isSubscribed: b.isSubscribed !== false,
    }
    if (b.isDefault && fallback) {
      await store.updateCollection(fallback.id, settings, origin, signal)
      target.set(b.id, fallback.id)
      continue
    }
    const name = `jmap-${b.id}`
    const c =
      (await store.collectionByName('addressbook', name, signal)) ??
      (await store.createCollection({ kind: 'addressbook', name }, origin, signal))
    await store.updateCollection(c.id, settings, origin, signal)
    target.set(b.id, c.id)
  }
  let moved = 0
  for (const c of cards.values()) {
    if (c.destroyed) continue
    const { id, createdAt: _c, updatedAt: _u, at: _a, addressBookIds, ...rest } = c
    const ids = isObject(addressBookIds) ? Object.keys(addressBookIds) : []
    const into = ids.map((b) => target.get(b)).find((x) => x !== undefined) ?? fallback?.id
    if (!into) continue
    try {
      await putCard(
        gw,
        store,
        { book: into, name: `${id}.vcf` },
        { ...rest, version: '2.0' },
        { precondition: { type: 'none' }, origin, now: account.now() },
        signal,
      )
      moved++
    } catch (err) {
      gw.log.warn(`contacts migration: card ${id} of ${account.id} not moved`, err as Error)
    }
  }
  const entries = [...books.keys()]
    .map((id) => `${METADATA_ROOT}/addressbook/${id}`)
    .concat([...cards.keys()].map((id) => `${METADATA_ROOT}/contactcard/${id}`))
    .map((name) => ({ name, value: null }))
  await account.store.setMetadata(null, entries, signal)
  return moved
}

export function contactMethods(resolve: AccountResolver, gw: Groupware): [string, MethodSpec][] {
  const open = async (args: Args, ctx: MethodContext) => {
    const account = await resolve(ctx, str(args, 'accountId'))
    return { account, store: await gw.store(account, ctx.signal) }
  }

  async function bookGet(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, resolve, {
      allowAll: true,
      properties: ADDRESS_BOOK_PROPERTIES,
    })
    const store = await gw.store(account, ctx.signal)
    const state = gwState(await store.token(ctx.signal))
    const all = new Map((await visibleCollections(store, 'addressbook', ctx.signal)).map((c) => [c.id as string, c]))
    const list: Record<string, unknown>[] = []
    const notFound: string[] = []
    for (const id of ids ?? all.keys()) {
      const c = all.get(id)
      if (c) list.push(pick(bookOf(c), properties))
      else notFound.push(id)
    }
    return { accountId: account.id, state, list, notFound }
  }

  const changes = (what: 'objects' | 'collections') => async (args: Args, ctx: MethodContext) => {
    const { account, maxChanges } = await changesArgs(args, ctx, resolve)
    const store = await gw.store(account, ctx.signal)
    const r = await gwChanges(store, 'addressbook', what, str(args, 'sinceState'), maxChanges, ctx.signal)
    return { accountId: account.id, ...r }
  }

  async function bookSet(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    const store = await gw.store(account, ctx.signal)
    const oldState = gwState(await store.token(ctx.signal))
    checkState(ifInState, oldState)
    const origin = gw.origin(ctx)
    const result = new SetResult()
    const removeContents = optBool(args, 'onDestroyRemoveContents', false)
    const books = new Map((await visibleCollections(store, 'addressbook', ctx.signal)).map((c) => [c.id as string, c]))
    const refetch = async (c: Collection) => (isView(store) ? store.collection(c.id, ctx.signal) : c)
    for (const [cid, obj] of Object.entries(create))
      await result.each('create', cid, ctx, async () => {
        for (const p of ['id', 'isDefault', 'myRights']) if (p in obj) throw invalidProperties([p], 'server-set')
        const { shareWith, ...props } = obj
        const shares =
          shareWith === undefined || shareWith === null
            ? []
            : shareWithChanges('addressbook', {}, shareWith, account.owner.principalId)
        const v = book(props)
        const made = await gwTry(async () => {
          const c = await store.createCollection(
            {
              kind: 'addressbook',
              name: randomUUID(),
              displayName: v.name,
              description: v.description,
              sortOrder: v.sortOrder,
            },
            origin,
            ctx.signal,
          )
          await writeCollectionShares(store, c.id, shares, origin, ctx.signal)
          // a delegate holding only the template's `k` keeps no per-user state on what it created
          if (isView(store) && !store.isOwner && !rightsOn(c).includes('l')) return c
          return refetch(
            v.isSubscribed ? c : await store.updateCollection(c.id, { isSubscribed: false }, origin, ctx.signal),
          )
        })
        books.set(made.id, made)
        ctx.createdIds.set(cid, made.id)
        const { name: _n, shareWith: given, ...serverSet } = bookOf(made)
        const normalised = normalisedShareWith('addressbook', shares, given as never)
        // RFC 8620 §5.3: shareWith comes back only when the client did not send it or the server changed it
        result.created[cid] = {
          ...serverSet,
          ...(shareWith === undefined ? { shareWith: given } : normalised ? { shareWith: normalised } : {}),
        }
      })
    for (const [rawId, patch] of Object.entries(update))
      await result.each('update', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId)
        const current = books.get(id)
        if (!current) throw new SetError('notFound')
        const before = bookOf(current)
        const sharing = Object.keys(patch).some((k) => k === 'shareWith' || k.startsWith('shareWith/'))
        if (sharing && !rightsOn(current).includes('a'))
          throw new SetError('forbidden', 'changing shareWith needs mayShare')
        const currentShares = before.shareWith as ReturnType<typeof shareWithOf>
        const shares = sharing
          ? shareWithChanges(
              'addressbook',
              currentShares ?? {},
              patchedShareWith(currentShares, patch),
              account.owner.principalId,
            )
          : []
        const ro = patchedProperties(patch).filter((p) => ['id', 'isDefault', 'myRights'].includes(p))
        if (ro.length) throw invalidProperties(ro, 'server-set')
        const { id: _id, isDefault: _d, myRights: _r, shareWith: _s, ...rest } = applyPatch(before, patch)
        const v = book(rest)
        // only what changed: a sharee changes its own subscription without `x` (DESIGN §4)
        const changed = Object.fromEntries(
          Object.entries({
            displayName: v.name,
            description: v.description,
            sortOrder: v.sortOrder,
            isSubscribed: v.isSubscribed,
          }).filter(([k, x]) => x !== before[k === 'displayName' ? 'name' : k]),
        )
        await gwTry(() => writeCollectionShares(store, id as CollectionId, shares, origin, ctx.signal))
        const next = await refetch(
          Object.keys(changed).length
            ? await gwTry(() => store.updateCollection(id as CollectionId, changed, origin, ctx.signal))
            : current,
        )
        books.set(id, next)
        if ('isSubscribed' in changed && !account.isOwn) account.access?.subscriptionsChanged()
        const normalised = normalisedShareWith('addressbook', shares, bookOf(next).shareWith as never)
        result.updated[rawId] = normalised ? { shareWith: normalised } : null
      })
    for (const rawId of destroy)
      await result.each('destroy', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId)
        const current = books.get(id)
        if (!current) throw new SetError('notFound')
        if (current.role === 'default') throw new SetError('forbidden', 'the default address book cannot be destroyed')
        if (!rightsOn(current).includes('x')) throw new SetError('forbidden', 'needs mayDelete')
        if (!removeContents)
          for await (const page of store.get(current.id, null, {}, ctx.signal))
            if (page.length) throw new SetError('addressBookHasContents')
        await gwTry(() => store.deleteCollection(current.id, origin, ctx.signal))
        books.delete(id)
        result.destroyed.push(rawId)
      })
    await setDefault(store, books, result, optStr(args, 'onSuccessSetIsDefault'), ctx, origin)
    return result.toJSON(account.id, oldState, gwState(await store.token(ctx.signal)))
  }

  async function cardGet(args: Args, ctx: MethodContext) {
    const { account, store } = await open(args, ctx)
    const state = gwState(await store.token(ctx.signal))
    const asked = optStrList(args, 'ids')?.map((id) => ctx.resolveId(id)) ?? null
    if (asked && asked.length > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge')
    const properties = optStrList(args, 'properties')
    const found = new Map<string, CardJson>()
    if (asked === null) for (const c of await allCards(store, ctx.signal)) found.set(c.id, c)
    else
      for (const o of await store.getById(asked as ObjectId[], { parsed: true }, ctx.signal))
        if (isCard(o)) found.set(o.id, cardJson(o))
    if (asked === null && found.size > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge')
    const list: Record<string, unknown>[] = []
    const notFound: string[] = []
    for (const id of asked ?? found.keys()) {
      const c = found.get(id)
      if (c) list.push(pick(c, properties))
      else notFound.push(id)
    }
    return { accountId: account.id, state, list, notFound }
  }

  async function checkMedia(account: JmapAccount, c: Readonly<Record<string, unknown>>, ctx: MethodContext) {
    const media = isObject(c.media) ? { ...(c.media as Record<string, Record<string, unknown>>) } : null
    if (!media) return c
    let embedded = 0
    for (const [key, m] of Object.entries(media)) {
      if (typeof m.blobId !== 'string') continue
      const blob = await resolveBlob(account, ctx.resolveId(m.blobId), ctx)
      if (!blob) throw new SetError('blobNotFound', `blob ${m.blobId} not found`, { notFound: [m.blobId] })
      if (m.kind === 'photo' && !blob.type.startsWith('image/'))
        throw invalidProperties(['media'], 'a photo must be an image')
      if (m.uri !== undefined) continue
      embedded += blob.size
      if (embedded > ctx.limits.maxSizeUpload)
        throw new SetError('tooLarge', `the media are over ${ctx.limits.maxSizeUpload} bytes`)
      // CardDAV clients cannot fetch JMAP blobs: the vCard carries the bytes (RFC 9610 §3)
      const bytes = await readAll(await blob.open(ctx.signal))
      const type = typeof m.mediaType === 'string' ? m.mediaType : blob.type
      media[key] = {
        ...m,
        blobId: blob.id,
        mediaType: type,
        uri: `data:${type};base64,${bytes.toString('base64')}`,
      }
    }
    return { ...c, media }
  }

  const bookIdArg = (v: unknown, books: ReadonlyMap<string, Collection>, ctx: MethodContext): CollectionId => {
    if (!isObject(v) || !Object.values(v).every((x) => x === true)) throw invalidProperties(['addressBookIds'])
    const ids = Object.keys(v).map((id) => ctx.resolveId(id))
    if (ids.length !== 1 || !books.has(ids[0] as string))
      throw invalidProperties(['addressBookIds'], 'a card belongs to exactly one existing address book')
    return ids[0] as CollectionId
  }

  async function cardSet(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    const store = await gw.store(account, ctx.signal)
    const oldState = gwState(await store.token(ctx.signal))
    checkState(ifInState, oldState)
    const books = new Map((await visibleCollections(store, 'addressbook', ctx.signal)).map((c) => [c.id as string, c]))
    const origin = gw.origin(ctx)
    const result = new SetResult()
    const now = account.now()
    /** RFC 9610 §2: creating, changing and destroying cards needs mayWrite. */
    const mayWrite = (book: CollectionId) => {
      const c = books.get(book)
      if (!c || !hasRights(rightsOn(c), 'iwte')) throw new SetError('forbidden', 'mayWrite is needed')
    }
    for (const [cid, obj] of Object.entries(create))
      await result.each('create', cid, ctx, async () => {
        if ('id' in obj) throw invalidProperties(['id'], 'server-set')
        const into = bookIdArg(obj.addressBookIds, books, ctx)
        mayWrite(into)
        const value = card(await checkMedia(account, obj, ctx), now)
        // RFC 9610 §3: one card per uid in the account (the store checks only per address book)
        const existingId = await byUid(store, value.uid as string, ctx.signal)
        if (existingId) throw new SetError('alreadyExists', 'a card with this uid exists', { existingId })
        const r = await gwTry(() =>
          putCard(
            gw,
            store,
            { book: into, name: `${randomUUID()}.vcf` },
            value,
            { precondition: { type: 'absent' }, origin, now },
            ctx.signal,
          ),
        )
        ctx.createdIds.set(cid, r.id)
        result.created[cid] = {
          id: r.id,
          '@type': 'Card',
          version: '2.0',
          uid: value.uid,
          created: value.created,
          updated: value.updated,
        }
      })
    for (const [rawId, patch] of Object.entries(update))
      await result.each('update', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId) as ObjectId
        const [current] = (await store.getById([id], { parsed: true }, ctx.signal)).filter(isCard)
        if (!current) throw new SetError('notFound')
        if ('id' in patch) throw invalidProperties(['id'], 'immutable')
        const before = cardJson(current)
        const { id: _id, ...next } = applyPatch(before, patch)
        if (next.uid !== before.uid) throw invalidProperties(['uid'], 'immutable')
        const into = bookIdArg(next.addressBookIds, books, ctx)
        mayWrite(current.collection)
        mayWrite(into)
        const value = card(await checkMedia(account, next, ctx), now, before)
        let etag = current.etag
        if (into !== current.collection)
          etag = (
            await gwTry(() =>
              store.move(
                current.collection,
                current.name,
                into,
                current.name,
                { precondition: { type: 'match', etag }, overwrite: false, origin },
                ctx.signal,
              ),
            )
          ).etag
        await gwTry(() =>
          putCard(
            gw,
            store,
            { book: into, name: current.name },
            value,
            { precondition: { type: 'match', etag }, origin, now },
            ctx.signal,
          ),
        )
        result.updated[rawId] = { updated: value.updated }
      })
    for (const rawId of destroy)
      await result.each('destroy', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId) as ObjectId
        const [current] = (await store.getById([id], { parsed: true }, ctx.signal)).filter(isCard)
        if (!current) throw new SetError('notFound')
        mayWrite(current.collection)
        await gwTry(() =>
          store.delete(current.collection, current.name, { type: 'match', etag: current.etag }, origin, ctx.signal),
        )
        result.destroyed.push(rawId)
      })
    return result.toJSON(account.id, oldState, gwState(await store.token(ctx.signal)))
  }

  async function results(store: GroupwareStore, args: Args, ctx: MethodContext) {
    const filter = optObject(args, 'filter')
    if (filter) validate(filter)
    const sort = (args.sort ?? [{ property: 'updated', isAscending: false }]) as unknown
    if (!Array.isArray(sort)) throw new MethodError('invalidArguments', 'sort must be a list')
    for (const s of sort as Record<string, unknown>[])
      if (!isObject(s) || !SORTS.includes(s.property as string))
        throw new MethodError('unsupportedSort', `cannot sort by ${String((s as Record<string, unknown>)?.property)}`)
    return (await allCards(store, ctx.signal))
      .filter((c) => !filter || matches(c, filter, fields(c)))
      .toSorted((a, b) => {
        for (const s of sort as { property: string; isAscending?: boolean }[]) {
          const x = sortValue(a, s.property)
          const y = sortValue(b, s.property)
          if (x !== y) return (x < y ? -1 : 1) * (s.isAscending === false ? -1 : 1)
        }
        return a.id < b.id ? -1 : 1
      })
  }

  async function query(args: Args, ctx: MethodContext) {
    const { account, store } = await open(args, ctx)
    const queryState = gwState(await store.token(ctx.signal))
    const all = await results(store, args, ctx)
    let position = optInt(args, 'position') ?? 0
    const anchor = optStr(args, 'anchor')
    if (anchor !== null) {
      const at = all.findIndex((c) => c.id === anchor)
      if (at < 0) throw new MethodError('anchorNotFound')
      position = Math.max(0, at + (optInt(args, 'anchorOffset') ?? 0))
    } else if (position < 0) position = Math.max(0, all.length + position)
    const limit = optUint(args, 'limit') ?? all.length
    return {
      accountId: account.id,
      queryState,
      canCalculateChanges: true,
      position,
      ids: all.slice(position, position + limit).map((c) => c.id),
      ...(optBool(args, 'calculateTotal', false) ? { total: all.length } : {}),
    }
  }

  /** As Email/queryChanges: everything changed since the old state is removed, then added back where it now sits. */
  async function queryChanges(args: Args, ctx: MethodContext) {
    const { account, store } = await open(args, ctx)
    const since = str(args, 'sinceQueryState')
    if (parseGwState(since) === null) throw new MethodError('cannotCalculateChanges')
    const ch = await gwChanges(store, 'addressbook', 'objects', since, null, ctx.signal)
    const max = optUint(args, 'maxChanges')
    const changed = new Set([...ch.created, ...ch.updated, ...ch.destroyed])
    const all = await results(store, args, ctx)
    const added = all.flatMap((c, index) => (changed.has(c.id) ? [{ id: c.id, index }] : []))
    const removed = [...ch.updated, ...ch.destroyed]
    if (max !== null && removed.length + added.length > max) throw new MethodError('tooManyChanges')
    return {
      accountId: account.id,
      oldQueryState: since,
      newQueryState: ch.newState,
      removed,
      added,
      ...(optBool(args, 'calculateTotal', false) ? { total: all.length } : {}),
    }
  }

  async function copy(args: Args, ctx: MethodContext): Promise<Record<string, unknown>> {
    const accountId = str(args, 'accountId')
    const fromId = str(args, 'fromAccountId')
    if (fromId === accountId) throw new MethodError('invalidArguments', 'fromAccountId must differ from accountId')
    await resolve(ctx, fromId).catch((err) => {
      throw err instanceof MethodError && err.type === 'accountNotFound' ? new MethodError('fromAccountNotFound') : err
    })
    // with one account per user a second account is never reachable here
    throw new MethodError('accountNotFound')
  }

  return [
    ['AddressBook/get', { capability: CAP.contacts, handler: bookGet }],
    ['AddressBook/changes', { capability: CAP.contacts, handler: changes('collections') }],
    ['AddressBook/set', { capability: CAP.contacts, handler: bookSet }],
    ['ContactCard/get', { capability: CAP.contacts, handler: cardGet }],
    ['ContactCard/changes', { capability: CAP.contacts, handler: changes('objects') }],
    ['ContactCard/query', { capability: CAP.contacts, handler: query }],
    ['ContactCard/queryChanges', { capability: CAP.contacts, handler: queryChanges }],
    ['ContactCard/set', { capability: CAP.contacts, handler: cardSet }],
    ['ContactCard/copy', { capability: CAP.contacts, handler: copy }],
  ]
}

/**
 * `onSuccessSetIsDefault` (RFC 9610 §2.3, draft-ietf-jmap-calendars §4.3): after a /set with no failures, the target
 * collection becomes the default; both changed collections are reported with their new `isDefault`.
 */
export async function setDefault(
  store: GroupwareStore,
  collections: Map<string, Collection>,
  result: SetResult,
  requested: string | null,
  ctx: MethodContext,
  origin: GroupwareOrigin,
): Promise<void> {
  if (requested === null) return
  const failed =
    Object.keys(result.notCreated).length +
    Object.keys(result.notUpdated).length +
    Object.keys(result.notDestroyed).length
  const target = collections.get(ctx.resolveId(requested))
  if (failed || !target || target.role === 'default') return
  const previous = [...collections.values()].find((c) => c.role === 'default')
  const next = await store.updateCollection(target.id, { role: 'default' }, origin, ctx.signal)
  collections.set(next.id, next)
  const mark = (id: string, isDefault: boolean) => {
    const cid = [...ctx.createdIds].find(([, v]) => v === id)?.[0]
    if (cid && result.created[cid]) (result.created[cid] as Record<string, unknown>).isDefault = isDefault
    else result.updated[id] = { ...(result.updated[id] ?? {}), isDefault }
  }
  mark(next.id, true)
  if (previous) mark(previous.id, false)
}
