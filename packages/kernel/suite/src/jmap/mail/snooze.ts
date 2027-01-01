import type { Cancellable, MailboxId, MessageId } from 'haraka/core'
import { type ChangeOrigin, type MailboxInfo, type SpecialUse, StoreError, uidSet } from '#store'
import type { JmapAccount, StoredObject } from '../account.ts'
import { isObject } from '../args.ts'
import type { MethodContext } from '../dispatch.ts'
import { invalidProperties } from '../errors.ts'
import type { EmailRec } from '../view.ts'
import { utcDate } from './headers.ts'

/*
 * draft-ietf-extra-email-snooze-00 (expired) in JMAP shape: a `snoozed` mailbox role, a capability, and the Email
 * property `snoozed` = { until, moveToMailboxId? }. The draft's names live in this module only, so a later revision
 * changes one file. `setKeywords` is not supported: a woken message is always unread.
 */
export const SNOOZE_CAPABILITY = 'urn:ietf:params:jmap:mail:snooze'
export const SNOOZE_PROPERTY = 'snoozed'
export const SNOOZE_USE: SpecialUse = '\\Snoozed'

/** The name of the snoozed mailbox; a folder of this name takes the role, so filing mail into it is refused too. */
export const SNOOZE_MAILBOX = 'Snoozed'
/** The metadata object type holding one record per snoozed email, keyed by its EMAILID. */
const SNOOZE_TYPE = 'Snooze'

export const MAX_SNOOZE_MS = 365 * 86_400_000

export const snoozeAccountCapability = () => ({ maxSnoozeSeconds: MAX_SNOOZE_MS / 1000 })

/** The server moves mail without a client having asked for a spam-training move (`message_moved` into Junk). */
const SERVER: ChangeOrigin = { protocol: 'admin', session: null }
/** A woken message is new mail: the delivery origin makes its append move EmailDelivery, so it notifies. */
const DELIVERY: ChangeOrigin = { protocol: 'deliver', session: null }

export interface Snooze {
  readonly emailId: MessageId
  readonly until: number
  /** Where the message goes when it wakes; the Inbox when that mailbox is gone. */
  readonly returnMailboxId: MailboxId
  /** Its name too: a restored account keeps mailbox names, not ids. */
  readonly returnMailbox: string
}

const asSnooze = (o: StoredObject): Snooze => ({
  emailId: o.id as MessageId,
  until: o.until as number,
  returnMailboxId: o.returnMailboxId as MailboxId,
  returnMailbox: o.returnMailbox as string,
})

/** A record for `emailId` that returns to `mailbox`. */
export const newSnooze = (account: JmapAccount, emailId: MessageId, until: number, mailbox: MailboxId): Snooze => ({
  emailId,
  until,
  returnMailboxId: mailbox,
  returnMailbox: (account.view.mailboxes.get(mailbox) as MailboxInfo).name,
})

/**
 * Whether `name` (or a `:specialuse` of `\\Snoozed`) would file into the snoozed mailbox of an account with `boxes`.
 * Only snoozing fills that mailbox: a message put there another way has no wake time and stays.
 */
export function isSnoozedTarget(
  name: string,
  specialUse: string | null | undefined,
  boxes: readonly { readonly name: string; readonly specialUse: readonly string[] }[],
): boolean {
  if (specialUse?.toLowerCase() === SNOOZE_USE.toLowerCase()) return true
  return name === SNOOZE_MAILBOX || boxes.some((m) => m.name === name && m.specialUse.includes(SNOOZE_USE))
}

/** The snoozed mailbox of the account, if one exists. */
export const snoozedMailbox = (account: JmapAccount): MailboxInfo | undefined =>
  [...account.view.mailboxes.values()].find((m) => m.specialUse.includes(SNOOZE_USE))

const inbox = (account: JmapAccount): MailboxInfo | undefined =>
  [...account.view.mailboxes.values()].find((m) => m.name === 'INBOX')

const known = new WeakMap<JmapAccount, { readonly at: bigint; readonly records: ReadonlyMap<MessageId, Snooze> }>()

/**
 * Every live record of the account, by EMAILID, read again only after the view saw a metadata change: an Email/get
 * that lists mail asks on every call. A caller must not change the map.
 */
export async function snoozes(account: JmapAccount, signal?: Cancellable): Promise<ReadonlyMap<MessageId, Snooze>> {
  await account.view.sync(signal)
  const at = account.view.metadataAt
  const cached = known.get(account)
  if (cached?.at === at) return cached.records
  const live = await account.live(SNOOZE_TYPE, signal)
  const records = new Map([...live.values()].map((o) => [o.id as MessageId, asSnooze(o)]))
  known.set(account, { at, records })
  return records
}

/** The earliest wake time of the account's records, read without opening its mail view. */
export async function nextWake(account: JmapAccount, signal?: Cancellable): Promise<number | null> {
  let next: number | null = null
  for (const o of (await account.live(SNOOZE_TYPE, signal)).values())
    if (next === null || (o.until as number) < next) next = o.until as number
  return next
}

export const snoozedCopies = (account: JmapAccount, rec: EmailRec) => {
  const box = snoozedMailbox(account)
  return box ? rec.copies.filter((c) => c.mailbox === box.id) : []
}

/** The value of the Email property: null unless the email sits in the snoozed mailbox with a record. */
export function snoozedProperty(account: JmapAccount, rec: EmailRec, records: ReadonlyMap<MessageId, Snooze>) {
  const snooze = records.get(rec.id)
  if (!snooze || !snoozedCopies(account, rec).length) return null
  return { until: utcDate(snooze.until), moveToMailboxId: returnTarget(account, snooze)?.id ?? null }
}

/**
 * The snoozed mailbox, created (subscribed, role `snoozed`) on the first snooze. A mailbox the user already named
 * `Snoozed` takes the role. An IMAP client lists only subscribed folders, so the mailbox is always subscribed.
 */
export async function ensureSnoozedMailbox(account: JmapAccount, signal?: Cancellable): Promise<MailboxInfo> {
  const origin = account.origin(null)
  const found = () =>
    snoozedMailbox(account) ?? [...account.view.mailboxes.values()].find((m) => m.name === SNOOZE_MAILBOX)
  let box = found()
  if (!box) {
    try {
      box = await account.store.createMailbox(SNOOZE_MAILBOX, { specialUse: [SNOOZE_USE] }, origin, signal)
    } catch (err) {
      // another request made it first
      if (!(err instanceof StoreError)) throw err
      await account.view.sync(signal)
      box = found()
      if (!box) throw err
    }
  } else if (!box.specialUse.includes(SNOOZE_USE))
    box = await account.store.updateMailbox(box.id, { specialUse: [SNOOZE_USE] }, origin, signal)
  if (!box.subscribed) await account.store.subscribe(box.name, true, signal)
  await account.view.sync(signal)
  return account.view.mailboxes.get(box.id) as MailboxInfo
}

/** The `snoozed` value of an Email/set update: when, and where the message returns to. */
export function parseSnoozed(value: unknown, account: JmapAccount, ctx: MethodContext, now: number) {
  if (!isObject(value)) throw invalidProperties([SNOOZE_PROPERTY], 'must be an object or null')
  const unknown = Object.keys(value).filter((k) => k !== 'until' && k !== 'moveToMailboxId')
  if (unknown.length)
    throw invalidProperties(
      unknown.map((k) => `${SNOOZE_PROPERTY}/${k}`),
      'unknown property',
    )
  const until = typeof value.until === 'string' && value.until.endsWith('Z') ? Date.parse(value.until) : Number.NaN
  if (Number.isNaN(until)) throw invalidProperties([`${SNOOZE_PROPERTY}/until`], 'must be a UTCDate')
  if (until <= now) throw invalidProperties([`${SNOOZE_PROPERTY}/until`], 'must be in the future')
  if (until > now + MAX_SNOOZE_MS) throw invalidProperties([`${SNOOZE_PROPERTY}/until`], 'at most one year ahead')
  let returnTo: MailboxId | null = null
  if (value.moveToMailboxId !== undefined && value.moveToMailboxId !== null) {
    returnTo = ctx.resolveId(String(value.moveToMailboxId)) as MailboxId
    if (!account.view.mailboxes.has(returnTo) || snoozedMailbox(account)?.id === returnTo)
      throw invalidProperties([`${SNOOZE_PROPERTY}/moveToMailboxId`], 'no such mailbox to return to')
  }
  return { until, returnTo }
}

/** Where a message snoozed from `copies` returns to when the caller named no mailbox: the mailbox it sits in. */
export function defaultReturn(account: JmapAccount, rec: EmailRec): MailboxId | null {
  const box = snoozedMailbox(account)
  return rec.copies.find((c) => c.mailbox !== box?.id)?.mailbox ?? inbox(account)?.id ?? null
}

/**
 * The mailbox a woken or unsnoozed message goes to: its return mailbox, else the Inbox. The id is trusted only while
 * the mailbox still has the recorded name: a restore numbers mailboxes afresh, and a renamed mailbox keeps its id.
 */
export function returnTarget(account: JmapAccount, snooze: Snooze | undefined): MailboxInfo | undefined {
  const mailboxes = [...account.view.mailboxes.values()]
  const byId = snooze && account.view.mailboxes.get(snooze.returnMailboxId)
  const byName = snooze && mailboxes.find((m) => m.name === snooze.returnMailbox)
  return (byId && byId.name === snooze.returnMailbox ? byId : (byName ?? byId)) || inbox(account)
}

/** Writes and deletes records in one metadata commit. */
export async function writeSnoozes(
  account: JmapAccount,
  changes: ReadonlyMap<MessageId, Omit<Snooze, 'emailId'> | null>,
  signal?: Cancellable,
): Promise<void> {
  if (!changes.size) return
  await account.updateObjects(
    SNOOZE_TYPE,
    (live) => new Map([...changes].filter(([id, v]) => v !== null || live.has(id))),
    signal,
  )
}

/**
 * Brings one due message back: a move out of the snoozed mailbox (one commit, so of two racing processes one finds
 * the message gone), then a REPLACE in the target that dates it now and marks it unread, so it sorts first and
 * notifies like new mail. A crash between the two leaves the message in the target with its old date.
 * Returns whether this call woke it.
 */
export async function wake(account: JmapAccount, snooze: Snooze, now: number, signal?: Cancellable): Promise<boolean> {
  await account.view.sync(signal)
  const rec = account.view.emails.get(snooze.emailId)
  const copy = rec && snoozedCopies(account, rec)[0]
  const target = returnTarget(account, snooze)
  if (!rec || !copy || !target) {
    await writeSnoozes(account, new Map([[snooze.emailId, null]]), signal)
    return false
  }
  const box = snoozedMailbox(account) as MailboxInfo
  const moved = await account.store.copy(box.id, uidSet([copy.uid]), target.id, true, SERVER, signal)
  await writeSnoozes(account, new Map([[snooze.emailId, null]]), signal)
  const mapping = moved.mapping[0]
  if (!mapping) return false
  const flags = copy.flags.filter((f) => f.toLowerCase() !== '\\seen')
  await account.store.replace(
    target.id,
    mapping[1],
    { blob: { id: rec.blobId, size: rec.size, created: false }, flags, internalDate: now },
    DELIVERY,
    signal,
  )
  return true
}
