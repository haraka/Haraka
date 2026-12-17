import type { BlobId, Cancellable, MailboxId, Rights, Uid } from 'haraka/core'
import { hasAnyRight, hasRights, KNOWN_RIGHTS, normalizeRights, SUPPORTED_RIGHTS } from 'haraka/core'
import { Lru } from 'haraka/core/lru'
import type { AccountStore, AppendInput } from '../account-store.ts'
import type { Change, ChangeBeacon } from '../changes.ts'
import { StoreError } from '../errors.ts'
import { hasFlag } from '../flags.ts'
import type { AclEntry, Flag, FlagChange, MailboxInfo, MetadataEntry } from '../model.ts'
import { parentName } from '../names.ts'
import { uidSet, uidsOf } from '../uidset.ts'
import { isPrivate } from '../core/engine.ts'
import type { AccountSharingSettings, MailView, VisibleMailbox } from './contract.ts'
import type { Ctx, GrantTarget, Refusals, SharingCore } from './core.ts'

export const mailRefusals: Refusals = {
  hidden: (what) => new StoreError('STORE_NO_MAILBOX', `${what} does not exist`),
  denied: (what) => new StoreError('STORE_NO_PERMISSION', what),
  cannot: (what) => new StoreError('STORE_CANNOT', what),
  limit: (what) => new StoreError('STORE_LIMIT', what),
}

type RightsMap = Map<MailboxId, { info: MailboxInfo; rights: Rights }>

const ALL = { ranges: [[1, 0xffff_ffff]] } as const
const MESSAGE_CHANGES = new Set<string>(['append', 'flags', 'expunge'])

/** RFC 4314 §4: `s` sets \Seen, `t` \Deleted, `w` every other flag (the "shared flag rights"). */
export const mayFlag = (rights: Rights, flag: Flag): boolean => {
  const lower = flag.toLowerCase()
  return rights.includes(lower === '\\seen' ? 's' : lower === '\\deleted' ? 't' : 'w')
}

const isSharedImapSieve = (name: string) => /^\/shared\/imapsieve(\/|$)/i.test(name)
const isPrivateImapSieve = (name: string) => /^\/private\/imapsieve(\/|$)/i.test(name)

async function collect<T>(pages: AsyncIterable<readonly T[]>): Promise<T[]> {
  const out: T[] = []
  for await (const page of pages) out.push(...page)
  return out
}

/** What the actor writes into another's account, through `SharingHooks.othersWrite`; its own as given. */
async function written(v: View, messages: readonly AppendInput[], signal?: Cancellable): Promise<AppendInput[]> {
  const see = v.core.hooks.othersWrite
  if (v.isOwner || see === undefined) return [...messages]
  const out: AppendInput[] = []
  for (const m of messages) out.push(await see(m, v.inner, signal))
  return out
}

const STATE = Symbol('mail view state')

const READ_BLOBS = 4096

/** What one view holds; its methods live once, on `methods`. */
interface View {
  readonly core: SharingCore
  readonly ctx: Ctx
  readonly inner: AccountStore
  readonly isOwner: boolean
  /** The owner's own store, for writes the actor makes as the system (ACLs it may not read itself). */
  readonly system: () => Promise<AccountStore>
  /**
   * Blobs this view read, by a mailbox holding them; still checked against that mailbox's current rights. The most
   * recent `READ_BLOBS` only: a forgotten one is looked up again.
   */
  readonly readBlobs: Lru<BlobId, MailboxId>
  /** Per mailbox: the ACL as of the mailbox's `modseq`, which every ACL change moves. */
  readonly acls: Map<MailboxId, { readonly modseq: bigint; readonly acl: readonly AclEntry[] }>
}

interface Viewed {
  readonly [STATE]: View
}

type Methods = Omit<MailView, 'account' | 'actor' | 'owner' | 'isOwner' | 'settings'>

async function rightsOf(v: View, mailbox: MailboxId, signal?: Cancellable): Promise<Rights> {
  if (v.isOwner) return (await v.inner.mailboxes(signal)).some((m) => m.id === mailbox) ? SUPPORTED_RIGHTS.mailbox : ''
  await v.core.refresh(v.ctx, signal)
  try {
    return v.core.rights('mailbox', await v.inner.getAcl(mailbox, signal), v.ctx)
  } catch (err) {
    if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return ''
    throw err
  }
}

/** Every mailbox with the actor's rights; ACLs re-read only for mailboxes whose modseq moved. */
async function rightsMap(v: View, signal?: Cancellable): Promise<RightsMap> {
  const out = new Map<MailboxId, { info: MailboxInfo; rights: Rights }>()
  await v.core.refresh(v.ctx, signal)
  for (const info of await v.inner.mailboxes(signal)) {
    let rights = SUPPORTED_RIGHTS.mailbox
    if (!v.isOwner) {
      let cached = v.acls.get(info.id)
      if (cached?.modseq !== info.modseq) {
        cached = { modseq: info.modseq, acl: await v.inner.getAcl(info.id, signal) }
        v.acls.set(info.id, cached)
      }
      rights = v.core.rights('mailbox', cached.acl, v.ctx)
    }
    out.set(info.id, { info, rights })
  }
  return out
}

/** A mailbox as the actor sees it: a parent it cannot list is skipped for the nearest listed ancestor, else none. */
function visible(map: RightsMap, info: MailboxInfo, rights: Rights): VisibleMailbox {
  let p = info.parent
  while (p !== null && !(map.get(p) as { rights: Rights }).rights.includes('l'))
    p = (map.get(p) as { info: MailboxInfo }).info.parent
  return { ...info, parent: p, myRights: rights }
}

/** Rule 2: unknown answers as missing; known without the right is NOPERM. */
async function need(
  v: View,
  mailbox: MailboxId,
  letters: Rights,
  anyOf?: Rights,
  signal?: Cancellable,
): Promise<Rights> {
  if (v.isOwner) return SUPPORTED_RIGHTS.mailbox
  const rights = await rightsOf(v, mailbox, signal)
  if (!hasAnyRight(rights, KNOWN_RIGHTS)) throw mailRefusals.hidden(`mailbox ${mailbox}`)
  if (!hasRights(rights, letters) || (anyOf !== undefined && !hasAnyRight(rights, anyOf)))
    throw mailRefusals.denied(`mailbox ${mailbox} needs ${letters}${anyOf ? ` and one of ${anyOf}` : ''}`)
  return rights
}

/** `p` alone does not make a mailbox known, so it is checked before the known-ness rule. */
async function needPost(v: View, mailbox: MailboxId, signal?: Cancellable) {
  const rights = await rightsOf(v, mailbox, signal)
  if (rights.includes('p')) return rights
  return need(v, mailbox, 'p', undefined, signal)
}

function keepFlags(rights: Rights, flags: readonly Flag[]) {
  return flags.filter((f) => mayFlag(rights, f))
}

async function template(v: View, signal?: Cancellable) {
  await v.core.refresh(v.ctx, signal)
  return v.core.template('mailbox', (await (await v.core.sharing(v.ctx.account, signal)).shares(signal)).shares, v.ctx)
}

/** CREATE and RENAME targets: `k` on the parent, or in the account template for a top-level name. */
async function needCreate(v: View, name: string, signal?: Cancellable) {
  if (v.isOwner) return
  const parent = parentName(name)
  const existing = parent === null ? undefined : (await v.inner.mailboxes(signal)).find((m) => m.name === parent)
  const rights = existing ? await rightsOf(v, existing.id, signal) : await template(v, signal)
  if (rights.includes('k')) return
  // rule 2 for the account: an actor who knows nothing in it is told it does not exist
  const known =
    hasAnyRight(await template(v, signal), KNOWN_RIGHTS) ||
    [...(await rightsMap(v, signal)).values()].some((m) => hasAnyRight(m.rights, `${KNOWN_RIGHTS}p`))
  throw known ? mailRefusals.denied(`creating ${name} needs k`) : mailRefusals.hidden('the account')
}

function target(v: View, store: AccountStore, mb: MailboxInfo, acl: readonly AclEntry[]): GrantTarget {
  return {
    kind: 'mailbox',
    object: mb.id,
    name: mb.name,
    acl,
    write: (entry) => store.setAcl(mb.id, entry),
    async subscribe(principal) {
      const theirs = await v.core.hooks.openFor(v.ctx.account, principal)
      try {
        await theirs.subscribe(mb.name, true)
      } finally {
        await theirs.close()
      }
    },
  }
}

/** New mailboxes copy their parent's ACL and every account template, parents (shorter names) first. */
async function inherit(v: View, before: readonly MailboxInfo[], signal?: Cancellable) {
  const owner = await v.system()
  try {
    const known = new Set(before.map((m) => m.id))
    const { shares } = await (await v.core.sharing(v.ctx.account, signal)).shares(signal)
    const boxes = await owner.mailboxes(signal)
    for (const mb of boxes.filter((m) => !known.has(m.id)).sort((a, b) => a.name.length - b.name.length)) {
      const parent = mb.parent === null ? [] : await owner.getAcl(mb.parent, signal)
      const entries = new Map(parent.map((e) => [e.identifier, normalizeRights('mailbox', e.rights)]))
      for (const s of shares)
        if (s.rights.mailbox)
          entries.set(s.grantee, normalizeRights('mailbox', `${entries.get(s.grantee) ?? ''}${s.rights.mailbox}`))
      let acl: AclEntry[] = []
      for (const [identifier, rights] of entries) {
        await v.core.writeEntry(v.ctx, target(v, owner, mb, acl), identifier as never, rights, false, signal)
        acl = [...acl, { identifier, rights }]
      }
    }
  } finally {
    await owner.close()
  }
}

/** Change-log entries of mailboxes the actor cannot read are dropped; ACL changes become updates. */
async function visibleChanges(v: View, changes: readonly Change[], signal?: Cancellable): Promise<Change[]> {
  const map = await rightsMap(v, signal)
  const out: Change[] = []
  for (const c of changes) {
    const rights = c.mailbox === null ? 'l' : (map.get(c.mailbox)?.rights ?? '')
    const listed = rights.includes('l')
    switch (c.type) {
      case 'append':
      case 'flags':
      case 'expunge':
        if (rights.includes('r')) out.push(c)
        break
      case 'acl':
        out.push(
          listed
            ? { type: 'mailbox-update', modseq: c.modseq, mailbox: c.mailbox }
            : { type: 'mailbox-delete', modseq: c.modseq, mailbox: c.mailbox },
        )
        break
      case 'metadata':
        if (c.mailbox === null ? isPrivate(c.name) : listed) out.push(c)
        break
      default:
        if (listed || c.type === 'mailbox-delete') out.push(c)
    }
  }
  return out
}

const methods: Methods & ThisType<MailView & Viewed> = {
  async mailboxes(signal) {
    const v = this[STATE]
    const map = await rightsMap(v, signal)
    return [...map.values()].filter((m) => m.rights.includes('l')).map(({ info, rights }) => visible(map, info, rights))
  },
  async find(name, signal) {
    const v = this[STATE]
    const map = await rightsMap(v, signal)
    const found = [...map.values()].find((m) => m.info.name === name)
    return found && hasAnyRight(found.rights, KNOWN_RIGHTS) ? visible(map, found.info, found.rights) : null
  },
  async myRights(mailbox, signal) {
    const v = this[STATE]
    const rights = await rightsOf(v, mailbox, signal)
    return hasAnyRight(rights, KNOWN_RIGHTS) ? rights : ''
  },
  async status(mailbox, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'r', undefined, signal)
    return v.inner.status(mailbox, signal)
  },
  async select(mailbox, opts, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'r', undefined, signal)
    return v.inner.select(mailbox, opts, signal)
  },
  async *fetchMeta(mailbox, uids, fields, opts, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'r', undefined, signal)
    for await (const page of v.inner.fetchMeta(mailbox, uids, fields, opts, signal)) {
      for (const m of page) if (m.blob) v.readBlobs.set(m.blob, mailbox)
      yield page
    }
  },
  async openPart(range, signal) {
    const v = this[STATE]
    if (v.isOwner) return v.inner.openPart(range, signal)
    // a blob is readable through a readable mailbox that holds it
    const via = v.readBlobs.get(range.blob)
    if (via === undefined || !(await rightsOf(v, via, signal)).includes('r')) {
      v.readBlobs.delete(range.blob)
      for (const [id, { rights }] of await rightsMap(v, signal)) {
        if (!rights.includes('r')) continue
        for (const m of await collect(v.inner.fetchMeta(id, ALL, ['blob'], {}, signal)))
          if (m.blob === range.blob) v.readBlobs.set(range.blob, id)
      }
      if (v.readBlobs.get(range.blob) === undefined)
        throw new StoreError('BLOB_NOT_FOUND', `blob ${range.blob} is not readable`)
    }
    return v.inner.openPart(range, signal)
  },
  async resolvePart(ref, signal) {
    const v = this[STATE]
    await need(v, ref.mailbox, 'r', undefined, signal)
    const range = await v.inner.resolvePart(ref, signal)
    v.readBlobs.set(range.blob, ref.mailbox)
    return range
  },
  async search(mailbox, query, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'r', undefined, signal)
    return v.inner.search(mailbox, query, signal)
  },
  async searchAccount(mailboxes, query, signal) {
    const v = this[STATE]
    if (v.isOwner) return v.inner.searchAccount(mailboxes, query, signal)
    const map = await rightsMap(v, signal)
    const readable = (mailboxes ?? [...map.keys()]).filter((id) => map.get(id)?.rights.includes('r'))
    return readable.length ? v.inner.searchAccount(readable, query, signal) : []
  },
  async sort(mailbox, keys, query, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'r', undefined, signal)
    return v.inner.sort(mailbox, keys, query, signal)
  },
  async thread(mailbox, algorithm, query, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'r', undefined, signal)
    return v.inner.thread(mailbox, algorithm, query, signal)
  },
  blobWriter(signal) {
    return this[STATE].inner.blobWriter(signal)
  },
  async postTarget(name, signal) {
    const v = this[STATE]
    const mb = (await v.inner.mailboxes(signal)).find((m) => m.name === name)
    return mb && (await rightsOf(v, mb.id, signal)).includes('p') ? mb.id : null
  },
  async append(mailbox, messages, origin, signal) {
    const v = this[STATE]
    // RFC 4314 `p`: delivery (Sieve fileinto) posts; every other append inserts
    const posting = origin.protocol === 'deliver' && !v.isOwner
    const rights = posting ? await needPost(v, mailbox, signal) : await need(v, mailbox, 'i', undefined, signal)
    const kept = messages.map((m) => ({ ...m, flags: keepFlags(rights, m.flags) }))
    // a delivery into a shared mailbox (Sieve fileinto) is mail the server accepted, not the actor's own bytes
    return v.inner.append(mailbox, posting ? kept : await written(v, kept, signal), origin, signal)
  },
  async replace(mailbox, old, message, origin, signal) {
    const v = this[STATE]
    const rights = await need(v, mailbox, 'ite', undefined, signal)
    const [kept] = await written(v, [{ ...message, flags: keepFlags(rights, message.flags) }], signal)
    return v.inner.replace(mailbox, old, kept as AppendInput, origin, signal)
  },
  async store(mailbox, uids, change, unchangedSince, origin, signal) {
    const v = this[STATE]
    const rights = await need(v, mailbox, '', undefined, signal)
    if (v.isOwner || hasRights(rights, 'swt'))
      return v.inner.store(mailbox, uids, change, unchangedSince, origin, signal)
    const allowed = keepFlags(rights, change.flags)
    // rule 5: a STORE that may set none of its flags is refused; one that may set some keeps only those
    if (!hasAnyRight(rights, 'swt') || (change.flags.length > 0 && !allowed.length && change.op !== 'replace'))
      throw mailRefusals.denied(`mailbox ${mailbox}: no flag of ${change.flags.join(' ')} may be set`)
    if (change.op !== 'replace')
      return v.inner.store(mailbox, uids, { op: change.op, flags: allowed }, unchangedSince, origin, signal)
    // replace only the flags the actor may set; the others stay as they are
    const current = await collect(v.inner.fetchMeta(mailbox, uids, ['flags'], {}, signal))
    const present = [...new Set(current.flatMap((m) => m.flags as Flag[]))]
    const remove = present.filter((f) => mayFlag(rights, f) && !hasFlag(change.flags, f))
    const results = []
    for (const part of [
      { op: 'add', flags: allowed },
      { op: 'remove', flags: remove },
    ] as FlagChange[])
      if (part.flags.length) results.push(await v.inner.store(mailbox, uids, part, unchangedSince, origin, signal))
    return {
      modified: uidSet(results.flatMap((r) => [...uidsOf(r.modified)])),
      failed: uidSet(results.flatMap((r) => [...uidsOf(r.failed)])),
    }
  },
  async copy(from, uids, to, move, origin, signal) {
    const v = this[STATE]
    await need(v, from, move ? 'rte' : 'r', undefined, signal)
    const rights = await need(v, to, 'i', undefined, signal)
    const result = await v.inner.copy(from, uids, to, move, origin, signal)
    if (hasRights(rights, 'swt') || !result.mapping.length) return result
    // rule 5: copies keep only the flags the actor may set
    const copies = uidSet(result.mapping.map(([, u]) => u))
    const flags = (await collect(v.inner.fetchMeta(to, copies, ['flags'], {}, signal))).flatMap(
      (m) => m.flags as Flag[],
    )
    const drop = [...new Set(flags)].filter((f) => !mayFlag(rights, f))
    if (drop.length) await v.inner.store(to, copies, { op: 'remove', flags: drop }, null, origin, signal)
    return result
  },
  async expunge(mailbox, uids, origin, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'e', undefined, signal)
    return v.inner.expunge(mailbox, uids, origin, signal)
  },
  async createMailbox(name, opts, origin, signal) {
    const v = this[STATE]
    await needCreate(v, name, signal)
    const before = await v.inner.mailboxes(signal)
    const created = await v.inner.createMailbox(name, opts, origin, signal)
    await inherit(v, before, signal)
    return created
  },
  async renameMailbox(mailbox, name, origin, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'x', undefined, signal)
    await needCreate(v, name, signal)
    const before = await v.inner.mailboxes(signal)
    const renamed = await v.inner.renameMailbox(mailbox, name, origin, signal)
    await inherit(v, before, signal)
    return renamed
  },
  async deleteMailbox(mailbox, origin, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'x', undefined, signal)
    await v.inner.deleteMailbox(mailbox, origin, signal)
    await v.core.forgetObject(v.ctx.account, 'mailbox', mailbox, signal)
  },
  async updateMailbox(mailbox, patch, origin, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'x', undefined, signal)
    return v.inner.updateMailbox(mailbox, patch, origin, signal)
  },
  async subscribe(name, subscribed, signal) {
    const v = this[STATE]
    if (!v.isOwner && subscribed) {
      const mb = (await v.inner.mailboxes(signal)).find((m) => m.name === name)
      if (!mb) throw mailRefusals.hidden(`mailbox ${name}`)
      await need(v, mb.id, 'l', undefined, signal)
    }
    await v.inner.subscribe(name, subscribed, signal)
    if (!v.isOwner) await v.core.hooks.recount(v.ctx.actor.principal, v.ctx.account, signal)
  },
  subscriptions(signal) {
    return this[STATE].inner.subscriptions(signal)
  },
  async getAcl(mailbox, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'a', undefined, signal)
    return (await v.inner.getAcl(mailbox, signal)).map((e) => ({
      identifier: e.identifier,
      rights: normalizeRights('mailbox', e.rights),
    }))
  },
  async setAcl(mailbox, entry, signal) {
    const v = this[STATE]
    const rights = await need(v, mailbox, 'a', undefined, signal)
    const mb = (await v.inner.mailboxes(signal)).find((m) => m.id === mailbox) as MailboxInfo
    const owner = await v.system()
    try {
      const acl = await owner.getAcl(mailbox, signal)
      await v.core.grant(v.ctx, target(v, owner, mb, acl), entry, rights, mailRefusals, signal)
    } finally {
      await owner.close()
    }
  },
  async getMetadata(mailbox, names, opts, signal) {
    const v = this[STATE]
    if (mailbox === null) {
      const entries = await v.inner.getMetadata(null, names, opts, signal)
      return v.isOwner ? entries : entries.filter((e) => isPrivate(e.name))
    }
    await need(v, mailbox, 'l', 'rswip', signal)
    return v.inner.getMetadata(mailbox, names, opts, signal)
  },
  async setMetadata(mailbox, entries, signal) {
    const v = this[STATE]
    if (!v.isOwner) {
      const shared = entries.filter((e: MetadataEntry) => !isPrivate(e.name))
      if (mailbox === null) {
        if (shared.length) throw mailRefusals.denied("another account's server metadata")
      } else await need(v, mailbox, shared.length ? 'lw' : 'l', 'rswip', signal)
      // RFC 6785 §3.2: sharees may not attach imapsieve scripts to another user's mailbox or account
      if (entries.some((e: MetadataEntry) => isPrivateImapSieve(e.name)))
        throw mailRefusals.denied("cannot set imapsieve script on another account's mailbox")
    }
    // RFC 6785 §3.2: /shared/imapsieve/* is administrator-controlled and read-only through client views
    if (entries.some((e: MetadataEntry) => isSharedImapSieve(e.name)))
      throw mailRefusals.denied('/shared/imapsieve metadata is read-only')
    return v.inner.setMetadata(mailbox, entries, signal)
  },
  quota(signal) {
    return this[STATE].inner.quota(signal)
  },
  async changesSince(modseq, limit, signal) {
    const v = this[STATE]
    const r = await v.inner.changesSince(modseq, limit, signal)
    if (v.isOwner || r.status === 'expired') return r
    return { ...r, changes: await visibleChanges(v, r.changes, signal) }
  },
  watch(set, listener, signal) {
    const v = this[STATE]
    if (v.isOwner) return v.inner.watch(set, listener, signal)
    const deliver = async (beacon: ChangeBeacon) => {
      if (beacon.mailbox === null) return listener(beacon)
      // message changes need `r`, mailbox changes `l`; others are dropped
      const needed = beacon.types.some((t) => MESSAGE_CHANGES.has(t)) ? 'r' : 'l'
      await rightsOf(v, beacon.mailbox).then(
        (rights) => {
          if (rights.includes(needed)) listener(beacon)
        },
        () => listener(beacon),
      )
    }
    // the rights check is async: chained, beacons still reach the listener in the order they were published
    let delivered = Promise.resolve()
    return v.inner.watch(
      set,
      (beacon) => {
        delivered = delivered.then(() => deliver(beacon))
      },
      signal,
    )
  },
  async emailIds(mailbox, uids, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'r', undefined, signal)
    return v.inner.emailIds(mailbox, uids, signal)
  },
  async claimRecent(mailbox, through, signal) {
    const v = this[STATE]
    await need(v, mailbox, 'r', undefined, signal)
    return v.inner.claimRecent(mailbox, through, signal)
  },
  async copyFrom(source, from, uids, to, move, origin, signal) {
    const v = this[STATE]
    const rights = await need(v, to, 'i', undefined, signal)
    if (move) {
      const theirs = await source.myRights(from, signal)
      if (!hasAnyRight(theirs, KNOWN_RIGHTS)) throw mailRefusals.hidden(`mailbox ${from}`)
      if (!hasRights(theirs, 'rte')) throw mailRefusals.denied(`moving from ${from} needs te`)
    }
    const metas = await collect(source.fetchMeta(from, uids, ['blob', 'size', 'flags', 'internalDate'], {}, signal))
    if (!metas.length) {
      const status = await v.inner.status(to, signal)
      return { uidValidity: status.uidValidity, mapping: [], modseq: status.highestModseq }
    }
    const inputs: AppendInput[] = metas.map((m) => ({
      blob: { id: m.blob as BlobId, size: m.size as number, created: false },
      flags: keepFlags(rights, m.flags as Flag[]),
      internalDate: m.internalDate as number,
    }))
    const appended = await v.inner.append(to, await written(v, inputs, signal), origin, signal)
    if (move) {
      const moved = uidSet(metas.map((m) => m.uid))
      await source.store(from, moved, { op: 'add', flags: ['\\Deleted'] }, null, origin, signal)
      await source.expunge(from, moved, origin, signal)
    }
    return {
      uidValidity: appended.uidValidity,
      mapping: metas.map((m, i) => [m.uid, appended.uids[i] as Uid] as const),
      modseq: appended.modseq,
    }
  },
  close() {
    return this[STATE].inner.close()
  },
}

/**
 * One account's mail through the actor's rights (docs/reference/sharing.md §3); the owner's view checks nothing. Every
 * IMAP, POP3 and JMAP session holds one, so the methods are shared through the prototype: per-view closures cost
 * about 3 KB per idle session.
 */
export function mailView(
  core: SharingCore,
  ctx: Ctx,
  inner: AccountStore,
  settings: AccountSharingSettings,
  /** The owner's own store, for writes the actor makes as the system (ACLs it may not read itself). */
  system: () => Promise<AccountStore>,
): MailView {
  const state: View = {
    core,
    ctx,
    inner,
    isOwner: ctx.isOwner,
    system,
    readBlobs: new Lru(READ_BLOBS),
    acls: new Map(),
  }
  return Object.assign(Object.create(methods) as Methods, {
    account: ctx.account,
    actor: ctx.actor,
    owner: ctx.owner,
    isOwner: ctx.isOwner,
    settings,
    [STATE]: state,
  })
}
