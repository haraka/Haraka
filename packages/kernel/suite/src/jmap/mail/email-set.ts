import { type BlobId, hasRights, type MailboxId, type MessageId } from 'haraka/core'
import { type MimePart, messageIndexer } from '@haraka/message-index'
import type { BlobWriteResult, Flag, FlagChange } from '#store'
import { StoreError, uidSet } from '#store'
import { type Args, isObject, optStrList, str } from '../args.ts'
import type { JmapAccount } from '../account.ts'
import { blobBytes, resolveBlob } from '../blob.ts'
import type { MethodContext } from '../dispatch.ts'
import { invalidProperties, MethodError, SetError } from '../errors.ts'
import type { JmapPrincipal } from '../protocol.ts'
import {
  type AccountResolver,
  applyPatch,
  changesArgs,
  checkState,
  patchedProperties,
  SetResult,
  setArgs,
} from '../standard.ts'
import type { Copy, EmailRec } from '../view.ts'
import { decodeTransfer, mimePart, readAll } from './body.ts'
import { composeEmail } from './compose.ts'
import {
  bodyOptions,
  DEFAULT_EMAIL_PROPERTIES,
  EMAIL_PROPERTIES,
  flagOf,
  isKeyword,
  keywordsObject,
  MAX_KEYWORDS,
  mailboxIdsObject,
  parsedProperties,
} from './email.ts'
import {
  defaultReturn,
  ensureSnoozedMailbox,
  parseSnoozed,
  newSnooze,
  returnTarget,
  SNOOZE_PROPERTY,
  type Snooze,
  snoozedCopies,
  snoozedMailbox,
  snoozedProperty,
  snoozes,
  writeSnoozes,
} from './snooze.ts'

export interface EmailSetOptions {
  readonly hostname: string
  readonly now: () => number
  /** A snooze was written: the waker arms for its wake time. */
  readonly onSnooze?: (principal: JmapPrincipal, until: number) => void
}

/** `keep`: mailboxes the email is already in; only the `snoozed` property puts mail into the snoozed mailbox. */
function mailboxIdsArg(
  account: JmapAccount,
  ctx: MethodContext,
  v: unknown,
  property = 'mailboxIds',
  keep: readonly MailboxId[] = [],
): MailboxId[] {
  if (!isObject(v) || !Object.values(v).every((x) => x === true))
    throw invalidProperties([property], 'must map ids to true')
  const ids = Object.keys(v).map((id) => ctx.resolveId(id) as MailboxId)
  if (!ids.length) throw invalidProperties([property], 'an email must be in at least one mailbox')
  for (const id of ids) if (!account.view.mailboxes.has(id)) throw invalidProperties([property], `no mailbox ${id}`)
  const snoozed = snoozedMailbox(account)?.id
  if (snoozed && ids.includes(snoozed) && !keep.includes(snoozed))
    throw invalidProperties([property], `set the ${SNOOZE_PROPERTY} property to put mail in the snoozed mailbox`)
  return ids
}

/** The cap counts the keywords that are not system flags. An email that has more (an IMAP client is not capped) may change, but not gain any. */
function keywordsArg(v: unknown, had = 0): Flag[] {
  if (v === undefined || v === null) return []
  if (!isObject(v) || !Object.entries(v).every(([k, x]) => x === true && isKeyword(k)))
    throw invalidProperties(['keywords'], 'must map valid keywords to true')
  const keywords = Object.keys(v).map(flagOf)
  const custom = keywords.filter((f) => !f.startsWith('\\')).length
  if (custom > MAX_KEYWORDS && custom > had)
    throw new SetError('tooManyKeywords', `an email holds at most ${MAX_KEYWORDS} keywords`)
  return keywords
}

function receivedAtArg(v: unknown, now: number): number {
  if (v === undefined || v === null) return now
  const ms = typeof v === 'string' && v.endsWith('Z') ? Date.parse(v) : Number.NaN
  if (Number.isNaN(ms)) throw invalidProperties(['receivedAt'], 'must be a UTCDate')
  return ms
}

async function writeBlob(account: JmapAccount, bytes: Uint8Array, ctx: MethodContext): Promise<BlobWriteResult> {
  const writer = account.store.blobWriter(ctx.signal)
  await writer.write(bytes)
  return writer.commit(ctx.signal)
}

/** Appends to the first mailbox and copies to the rest; returns the new email after syncing the view. */
async function place(
  account: JmapAccount,
  blob: BlobWriteResult,
  mailboxes: readonly MailboxId[],
  flags: readonly Flag[],
  internalDate: number,
  ctx: MethodContext,
): Promise<EmailRec | null> {
  const origin = account.origin(null)
  const [first, ...rest] = mailboxes as [MailboxId, ...MailboxId[]]
  const appended = await account.store.append(first, [{ blob, flags, internalDate }], origin, ctx.signal)
  const uid = appended.uids[0] as number
  for (const to of rest) await account.store.copy(first, uidSet([uid]), to, false, origin, ctx.signal)
  await account.view.sync(ctx.signal)
  const id = account.view.byCopy.get(`${first}\u0000${uid}`)
  // the view indexes every message appended without \Deleted, as this one was, in a mailbox the user may read
  return (id && account.view.emails.get(id)) || null
}

/** Removes copies: `\Deleted` then UID EXPUNGE of exactly those UIDs, per mailbox. */
async function removeCopies(account: JmapAccount, copies: readonly Copy[], ctx: MethodContext) {
  const origin = account.origin(null)
  const byMailbox = new Map<MailboxId, number[]>()
  for (const c of copies) byMailbox.set(c.mailbox, [...(byMailbox.get(c.mailbox) ?? []), c.uid])
  for (const [mailbox, uids] of byMailbox) {
    const set = uidSet(uids)
    await account.store.store(mailbox, set, { op: 'add', flags: ['\\Deleted'] }, null, origin, ctx.signal)
    await account.store.expunge(mailbox, set, origin, ctx.signal)
  }
}

/** RFC 4314 §4 as RFC 8621 §2 applies it: \Seen needs `s`, \Deleted `t`, every other keyword `w`. */
const rightFor = (flag: Flag) => {
  const lower = flag.toLowerCase()
  return lower === '\\seen' ? 's' : lower === '\\deleted' ? 't' : 'w'
}

/** The user's rights per mailbox, read once per /set call (the view checks again on every write). */
function rightsCache(account: JmapAccount, ctx: MethodContext) {
  const known = new Map<MailboxId, Promise<string>>()
  return (mailbox: MailboxId) => {
    let r = known.get(mailbox)
    if (!r) {
      r = account.store.myRights(mailbox, ctx.signal)
      known.set(mailbox, r)
    }
    return r
  }
}

/** A store refusal of one email's write, as its SetError. */
const writeError = (err: unknown) =>
  new SetError(
    err instanceof StoreError && err.code === 'STORE_NO_PERMISSION' ? 'forbidden' : 'notFound',
    (err as Error).message,
  )

/**
 * The created email. Added to a mailbox the user may add to but not read (`i` without `r`, an IMAP drop box) it is
 * stored, and its id and thread stay unknown to the user: they are null.
 */
const createdView = (rec: EmailRec | null, blob: { readonly id: string; readonly size: number }) =>
  rec
    ? { id: rec.id, blobId: rec.blobId, threadId: rec.threadId, size: rec.size }
    : { id: null, blobId: blob.id, threadId: null, size: blob.size }

export function emailSetMethods(resolve: AccountResolver, opts: EmailSetOptions) {
  const synced: AccountResolver = async (ctx, id) => {
    const account = await resolve(ctx, id)
    await account.view.sync(ctx.signal)
    return account
  }

  async function changes(args: Args, ctx: MethodContext) {
    const { account, since, maxChanges } = await changesArgs(args, ctx, synced)
    return { accountId: account.id, ...(await account.view.changes('Email', since, maxChanges, ctx.signal)) }
  }

  /** Applies keyword and mailbox patches to many emails, batching store calls per mailbox and change. */
  async function update(
    account: JmapAccount,
    updates: readonly { rawId: string; rec: EmailRec; patch: Record<string, unknown> }[],
    result: SetResult,
    ctx: MethodContext,
  ) {
    const origin = account.origin(null)
    const rightsOf = rightsCache(account, ctx)
    /** RFC 8621 §2: a keyword change needs its right on every mailbox of the email. */
    const mayFlags = async (rec: EmailRec, flags: readonly Flag[]) => {
      for (const c of rec.copies) {
        const rights = await rightsOf(c.mailbox)
        if (!flags.every((f) => rights.includes(rightFor(f))))
          throw new SetError('forbidden', `changing ${flags.join(' ')} is not allowed in mailbox ${c.mailbox}`)
      }
    }
    const flagOps = new Map<string, { mailbox: MailboxId; change: FlagChange; uids: number[]; ids: string[] }>()
    let moves: { rawId: string; rec: EmailRec; add: MailboxId[]; remove: Copy[] }[] = []
    let records: ReadonlyMap<MessageId, Snooze> | undefined
    /** Snooze records to write before the moves, and the emails whose record goes once their move succeeded. */
    const snoozeWrites = new Map<MessageId, Snooze>()
    const snoozeRaw = new Map<MessageId, string>()
    const snoozeClears = new Map<string, MessageId>()
    for (const { rawId, rec, patch } of updates) {
      await result.each('update', rawId, ctx, async () => {
        const props = patchedProperties(patch)
        const bad = props.filter((p) => p !== 'keywords' && p !== 'mailboxIds' && p !== SNOOZE_PROPERTY)
        if (bad.length) throw invalidProperties(bad, 'only keywords, mailboxIds and snoozed can change')
        const snoozing = props.includes(SNOOZE_PROPERTY)
        if (snoozing) {
          if (!account.isOwn) throw new SetError('forbidden', 'snooze works in your own account only')
          if (props.includes('mailboxIds'))
            throw invalidProperties([SNOOZE_PROPERTY, 'mailboxIds'], 'cannot change together')
          records ??= await snoozes(account, ctx.signal)
        }
        const current = {
          keywords: keywordsObject(account, rec),
          mailboxIds: mailboxIdsObject(rec),
          ...(snoozing
            ? { [SNOOZE_PROPERTY]: snoozedProperty(account, rec, records as ReadonlyMap<MessageId, Snooze>) }
            : {}),
        }
        const next = applyPatch(current, patch)
        if (snoozing) {
          const known = (records as ReadonlyMap<MessageId, Snooze>).get(rec.id)
          const inSnoozed = snoozedCopies(account, rec)
          const value = next[SNOOZE_PROPERTY]
          if (value === undefined || value === null) {
            if (inSnoozed.length) {
              const target = returnTarget(account, known)
              if (!target) throw invalidProperties([SNOOZE_PROPERTY], 'no mailbox to return to')
              moves.push({ rawId, rec, add: [target.id], remove: inSnoozed })
            }
            if (known) snoozeClears.set(rawId, rec.id)
          } else {
            const wanted = parseSnoozed(value, account, ctx, opts.now())
            const box = await ensureSnoozedMailbox(account, ctx.signal)
            const returnMailboxId = wanted.returnTo ?? known?.returnMailboxId ?? defaultReturn(account, rec)
            if (!returnMailboxId) throw invalidProperties([SNOOZE_PROPERTY], 'no mailbox to return to')
            snoozeWrites.set(rec.id, newSnooze(account, rec.id, wanted.until, returnMailboxId))
            snoozeRaw.set(rec.id, rawId)
            if (!inSnoozed.length) moves.push({ rawId, rec, add: [box.id], remove: [...rec.copies] })
            opts.onSnooze?.(ctx.principal, wanted.until)
          }
        }
        const changeFlags = (mailbox: MailboxId, uid: number, change: FlagChange) => {
          const k = `${mailbox}\u0000${change.op}\u0000${change.flags.join(' ')}`
          const op = flagOps.get(k) ?? { mailbox, change, uids: [], ids: [] }
          op.uids.push(uid)
          op.ids.push(rawId)
          flagOps.set(k, op)
        }
        if (props.includes('keywords')) {
          const before = new Set([...account.view.keywordsOf(rec)].map((f) => f.toLowerCase()))
          const wanted = keywordsArg(next.keywords, [...before].filter((f) => !f.startsWith('\\')).length)
          const after = new Set(wanted.map((f) => f.toLowerCase()))
          await mayFlags(rec, [
            ...wanted.filter((f) => !before.has(f.toLowerCase())),
            ...[...account.view.keywordsOf(rec)].filter(
              (f) => !after.has(f.toLowerCase()) && f.toLowerCase() !== '\\deleted',
            ),
          ])
          if (!('keywords' in patch)) {
            for (const path of Object.keys(patch).filter((p) => p.startsWith('keywords/'))) {
              const kw = path.slice('keywords/'.length).replaceAll('~1', '/').replaceAll('~0', '~')
              // a value other than true is refused by keywordsArg above; removing an invalid keyword is not
              if (!isKeyword(kw)) throw invalidProperties(['keywords'], `bad keyword patch ${path}`)
              const change: FlagChange = { op: patch[path] === null ? 'remove' : 'add', flags: [flagOf(kw)] }
              for (const c of rec.copies) changeFlags(c.mailbox, c.uid, change)
            }
          } else
            for (const c of rec.copies) {
              const keep = c.flags.some((f) => f.toLowerCase() === '\\deleted') ? ['\\Deleted'] : []
              changeFlags(c.mailbox, c.uid, { op: 'replace', flags: [...wanted, ...keep].toSorted() })
            }
        }
        if (props.includes('mailboxIds')) {
          const wanted = mailboxIdsArg(
            account,
            ctx,
            next.mailboxIds,
            'mailboxIds',
            rec.copies.map((c) => c.mailbox),
          )
          const add = wanted.filter((m) => !rec.copies.some((c) => c.mailbox === m))
          const remove = rec.copies.filter((c) => !wanted.includes(c.mailbox))
          // RFC 8621 §2: mayAddItems where it arrives, mayRemoveItems where it leaves
          for (const m of add)
            if (!(await rightsOf(m)).includes('i')) throw new SetError('forbidden', `cannot add to mailbox ${m}`)
          for (const c of remove)
            if (!hasRights(await rightsOf(c.mailbox), 'te'))
              throw new SetError('forbidden', `cannot remove from mailbox ${c.mailbox}`)
          if (add.length || remove.length) moves.push({ rawId, rec, add, remove })
          // moved out by hand: a snooze of mail that is not in the snoozed mailbox is nothing
          if (snoozedCopies(account, rec).length && !wanted.includes(snoozedMailbox(account)?.id as MailboxId))
            snoozeClears.set(rawId, rec.id)
        }
        result.updated[rawId] = null
      })
    }
    const fail = (ids: readonly string[], err: unknown) => {
      for (const id of ids) {
        delete result.updated[id]
        result.notUpdated[id] = writeError(err).toJSON()
      }
    }
    for (const op of flagOps.values())
      await account.store
        .store(op.mailbox, uidSet(op.uids), op.change, null, origin, ctx.signal)
        .catch((err) => fail(op.ids, err))
    if (snoozeWrites.size) {
      try {
        await writeSnoozes(account, snoozeWrites, ctx.signal)
      } catch (err) {
        fail([...snoozeRaw.values()], err)
        moves = moves.filter((m) => !snoozeWrites.has(m.rec.id))
      }
    }
    for (const m of moves) {
      try {
        // one add and one remove is an IMAP MOVE: one commit, and spam training sees it (07 §5)
        const pairs = Math.min(m.add.length, m.remove.length)
        // plain copies first, while every current copy still exists to copy from
        const source = m.rec.copies[0] as Copy
        for (const to of m.add.slice(pairs))
          await account.store.copy(source.mailbox, uidSet([source.uid]), to, false, origin, ctx.signal)
        for (const [i, to] of m.add.slice(0, pairs).entries()) {
          const from = m.remove[i] as Copy
          await account.store.copy(from.mailbox, uidSet([from.uid]), to, true, origin, ctx.signal)
        }
        if (m.remove.length > pairs) await removeCopies(account, m.remove.slice(pairs), ctx)
      } catch (err) {
        fail([m.rawId], err)
      }
    }
    await clearSnoozes(
      account,
      [...snoozeClears].filter(([rawId]) => rawId in result.updated).map(([, id]) => id),
      ctx,
    )
  }

  /** The records of emails that left the snoozed mailbox; one that stays is cleaned when it would have woken. */
  async function clearSnoozes(account: JmapAccount, ids: readonly MessageId[], ctx: MethodContext) {
    if (!ids.length) return
    await writeSnoozes(account, new Map(ids.map((id) => [id, null])), ctx.signal).catch((err) =>
      ctx.log.warn('removing snooze records failed', err as Error),
    )
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update: updates, destroy } = await setArgs(args, ctx, synced)
    const view = account.view
    const oldState = String(view.states.Email)
    checkState(ifInState, oldState)
    const result = new SetResult()
    for (const [cid, obj] of Object.entries(create))
      await result.each('create', cid, ctx, async () => {
        const mailboxes = mailboxIdsArg(account, ctx, obj.mailboxIds)
        const flags = keywordsArg(obj.keywords)
        const receivedAt = receivedAtArg(obj.receivedAt, opts.now())
        const { mailboxIds: _m, keywords: _k, receivedAt: _r, ...message } = obj
        for (const p of Object.keys(message))
          if (!EMAIL_PROPERTIES.includes(p) && !p.startsWith('header:'))
            throw invalidProperties([p], 'unknown property')
        const bytes = await composeEmail(
          message,
          async (blobId) => {
            const blob = await resolveBlob(account, ctx.resolveId(blobId), ctx)
            return blob && { size: blob.size, bytes: async () => readAll(await blob.open(ctx.signal)) }
          },
          { ...opts, maxAttachmentBytes: ctx.limits.maxSizeBlob },
        )
        const blob = await writeBlob(account, bytes, ctx)
        const rec = await place(account, blob, mailboxes, flags, receivedAt, ctx)
        if (rec) ctx.createdIds.set(cid, rec.id)
        result.created[cid] = createdView(rec, blob)
      })
    const pending: { rawId: string; rec: EmailRec; patch: Record<string, unknown> }[] = []
    for (const [rawId, patch] of Object.entries(updates)) {
      const rec = view.emails.get(ctx.resolveId(rawId) as MessageId)
      if (!rec) result.notUpdated[rawId] = new SetError('notFound').toJSON()
      else pending.push({ rawId, rec, patch })
    }
    await update(account, pending, result, ctx)
    const doomed: Copy[] = []
    const snoozedDoomed: MessageId[] = []
    const rightsOf = rightsCache(account, ctx)
    for (const rawId of destroy) {
      const rec = view.emails.get(ctx.resolveId(rawId) as MessageId)
      if (!rec) result.notDestroyed[rawId] = new SetError('notFound').toJSON()
      else if (!(await Promise.all(rec.copies.map((c) => rightsOf(c.mailbox)))).every((r) => hasRights(r, 'te')))
        result.notDestroyed[rawId] = new SetError('forbidden', 'mayRemoveItems is needed in every mailbox').toJSON()
      else {
        doomed.push(...rec.copies)
        if (snoozedCopies(account, rec).length) snoozedDoomed.push(rec.id)
        result.destroyed.push(rawId)
      }
    }
    if (doomed.length) await removeCopies(account, doomed, ctx)
    await clearSnoozes(account, snoozedDoomed, ctx)
    await view.sync(ctx.signal)
    return result.toJSON(account.id, oldState, String(view.states.Email))
  }

  async function importEmails(args: Args, ctx: MethodContext) {
    const account = await synced(ctx, str(args, 'accountId'))
    const oldState = String(account.view.states.Email)
    checkState(typeof args.ifInState === 'string' ? args.ifInState : null, oldState)
    if (!isObject(args.emails) || !Object.values(args.emails).every(isObject))
      throw new MethodError('invalidArguments', 'emails must map creation ids to EmailImport objects')
    const emails = args.emails as Record<string, Record<string, unknown>>
    if (Object.keys(emails).length > ctx.limits.maxObjectsInSet) throw new MethodError('requestTooLarge')
    const result = new SetResult()
    for (const [cid, obj] of Object.entries(emails))
      await result.each('create', cid, ctx, async () => {
        // RFC 8620 §5.3: name every invalid property, not just the first
        const bad: string[] = []
        const check = <T>(f: () => T): T | undefined => {
          try {
            return f()
          } catch (err) {
            if (!(err instanceof SetError) || err.type !== 'invalidProperties') throw err
            bad.push(...((err.extra.properties as string[] | undefined) ?? []))
            return undefined
          }
        }
        const blobId = typeof obj.blobId === 'string' ? ctx.resolveId(obj.blobId) : null
        if (blobId === null) bad.push('blobId')
        const mailboxes = check(() => mailboxIdsArg(account, ctx, obj.mailboxIds))
        const flags = check(() => keywordsArg(obj.keywords))
        const receivedAt = check(() => receivedAtArg(obj.receivedAt, opts.now()))
        if (bad.length || blobId === null || !mailboxes || !flags || receivedAt === undefined)
          throw invalidProperties(bad)
        const blob = await resolveBlob(account, blobId, ctx)
        // RFC 8621 §4.8: an unknown blobId is invalidProperties here, not blobNotFound
        if (!blob) throw invalidProperties(['blobId'], `blob ${blobId} not found`)
        const written = blobId.includes(':')
          ? await writeBlob(account, (await blobBytes(account, blobId, ctx)) as Uint8Array, ctx)
          : { id: blobId as BlobId, size: blob.size, created: false }
        const rec = await place(account, written, mailboxes, flags, receivedAt, ctx)
        if (rec) ctx.createdIds.set(cid, rec.id)
        result.created[cid] = createdView(rec, written)
      })
    const out = result.toJSON(account.id, oldState, String(account.view.states.Email))
    return { accountId: account.id, oldState, newState: out.newState, created: out.created, notCreated: out.notCreated }
  }

  async function copy(args: Args, ctx: MethodContext) {
    const accountId = str(args, 'accountId')
    const fromId = str(args, 'fromAccountId')
    if (fromId === accountId) throw new MethodError('invalidArguments', 'fromAccountId must differ from accountId')
    const from = await synced(ctx, fromId).catch((err) => {
      if (err instanceof MethodError && err.type === 'accountNotFound') throw new MethodError('fromAccountNotFound')
      throw err
    })
    const account = await synced(ctx, accountId)
    const oldState = String(account.view.states.Email)
    checkState(typeof args.ifInState === 'string' ? args.ifInState : null, oldState)
    if (!isObject(args.create)) throw new MethodError('invalidArguments', 'create must be an object')
    const result = new SetResult()
    const destroyFrom: string[] = []
    for (const [cid, obj] of Object.entries(args.create as Record<string, Record<string, unknown>>))
      await result.each('create', cid, ctx, async () => {
        const source = from.view.emails.get(String(obj.id) as MessageId)
        if (!source) throw new SetError('notFound', `no email ${String(obj.id)}`)
        const mailboxes = mailboxIdsArg(account, ctx, obj.mailboxIds)
        const flags = 'keywords' in obj ? keywordsArg(obj.keywords) : [...from.view.keywordsOf(source)]
        const receivedAt = receivedAtArg(obj.receivedAt, source.receivedAt)
        // the same blob, read through the user's view of the source (so `r` there), appended through its view
        // of the target (`i`, and only the flags it may set); unlike `MailView.copyFrom`, receivedAt may change
        const blob = { id: source.blobId, size: source.size, created: false }
        const rec = await place(account, blob, mailboxes, flags, receivedAt, ctx)
        if (rec) ctx.createdIds.set(cid, rec.id)
        result.created[cid] = createdView(rec, blob)
        destroyFrom.push(source.id)
      })
    const out = result.toJSON(account.id, oldState, String(account.view.states.Email))
    if (args.onSuccessDestroyOriginal === true && destroyFrom.length)
      await ctx.invoke('Email/set', {
        accountId: fromId,
        destroy: destroyFrom,
        ...(typeof args.destroyFromIfInState === 'string' ? { ifInState: args.destroyFromIfInState } : {}),
      })
    return {
      fromAccountId: fromId,
      accountId: account.id,
      oldState,
      newState: out.newState,
      created: out.created,
      notCreated: out.notCreated,
    }
  }

  async function parse(args: Args, ctx: MethodContext) {
    const account = await synced(ctx, str(args, 'accountId'))
    const blobIds = [...new Set(optStrList(args, 'blobIds') ?? [])]
    if (blobIds.length > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge')
    const props = new Set(
      optStrList(args, 'properties') ??
        DEFAULT_EMAIL_PROPERTIES.filter((p) => !['id', 'mailboxIds', 'keywords', 'receivedAt', 'threadId'].includes(p)),
    )
    for (const p of props)
      if (!EMAIL_PROPERTIES.includes(p) && !p.startsWith('header:'))
        throw new MethodError('invalidArguments', `unknown property ${p}`)
    const body = bodyOptions(args)
    const parsed: Record<string, unknown> = {}
    const notParsable: string[] = []
    const notFound: string[] = []
    for (const raw of blobIds) {
      const id = ctx.resolveId(raw)
      const bytes = await blobBytes(account, id, ctx)
      if (!bytes) {
        notFound.push(raw)
        continue
      }
      const builder = messageIndexer.builder()
      builder.push(bytes)
      const index = builder.end({ blob: id as BlobId, internalDate: opts.now() })
      if (index.damaged && !index.jmap.bodyStructure.headers.length) {
        notParsable.push(raw)
        continue
      }
      const read = async (partId: string, limit: number | null) => {
        // partIds come from this index
        const part = mimePart(index.root, partId) as MimePart
        const decoded = decodeTransfer(bytes.subarray(part.body.start, part.body.end), part.transferEncoding)
        return limit === null ? decoded : decoded.subarray(0, limit)
      }
      const o = await parsedProperties(index, props, body, read, ctx.spend)
      for (const p of ['id', 'mailboxIds', 'keywords', 'receivedAt', 'threadId']) if (props.has(p)) o[p] = null
      if (props.has('blobId')) o.blobId = id
      if (props.has('size')) o.size = bytes.length
      parsed[raw] = o
    }
    return {
      accountId: account.id,
      parsed: Object.keys(parsed).length ? parsed : null,
      notParsable: notParsable.length ? notParsable : null,
      notFound: notFound.length ? notFound : null,
    }
  }

  return { changes, set, importEmails, copy, parse }
}
