import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, MailboxId, PrincipalId, Rights } from 'haraka/core'
import { hasAnyRight, hasRights, KNOWN_RIGHTS } from 'haraka/core'
import { bounded } from '@haraka/testing'
import {
  type CollectionId,
  GroupwareError,
  type GroupwareOrigin,
  groupwareParser,
  type ObjectId,
} from 'haraka-suite/groupware'
import {
  type Actor,
  type ChangeOrigin,
  type GroupwareView,
  type MailView,
  ACCOUNT_OPENS,
  StoreError,
  uidSet,
} from 'haraka-suite/store'
import { ENFORCEMENT_MATRIX, expandMatrix, type MatrixCase, type MatrixRow } from './matrix.ts'
import { card, event } from '../store/groupware-fixture.ts'
import { collect, input, message } from '../store/kit.ts'
import { CAST } from './principals.ts'
import { openWorld, type SharingHarness, type World } from './world.ts'

/** A case's result at the store level. `denied`: the call succeeded and did nothing (OK without the effect). */
export type Outcome = 'allowed' | 'denied' | 'refused' | 'hidden'

const ORIGIN: ChangeOrigin = { protocol: 'imap', session: null }
const GW_ORIGIN: GroupwareOrigin = { via: 'jmap', session: null, principal: null }
const COLLEAGUE = CAST.carol.id

/**
 * The wire result of a refusal, read as a store outcome: NOPERM, 403, 550 and `forbidden` are refusals of a known
 * object; NONEXISTENT, TRYCREATE, 404, `notFound`, `invalidProperties` and `accountNotFound` say it does not exist;
 * anything else ("not listed", "\Seen not set, OK") is a success without the effect.
 */
export function classify(text: string): Outcome {
  if (text === 'allowed') return 'allowed'
  if (/NOPERM|403|forbidden|550|READ-ONLY/.test(text)) return 'refused'
  if (/NONEXISTENT|TRYCREATE|404|notFound|invalidProperties|accountNotFound/.test(text)) return 'hidden'
  return 'denied'
}

/**
 * What the store may answer. An actor who knows nothing of the object (none, another tenant, revoked, or a grant
 * without a known right) may always get `hidden` (rule 2): the protocol turns it into its own text, such as IMAP's
 * NOPERM in selected state (RFC 4314 §5.1.1).
 */
export function acceptable(c: MatrixCase): readonly Outcome[] {
  const wire = classify(c.expect)
  const blind =
    c.actor === 'none' ||
    c.actor === 'other-tenant' ||
    c.actor === 'revoked' ||
    (c.grant !== null && !hasAnyRight(c.grant, KNOWN_RIGHTS))
  return blind && wire !== 'allowed' ? [wire, 'hidden'] : [wire]
}

/** One case's fixture: the object under test in the owner's account and the actor's views of it. */
export interface CaseEnv {
  readonly w: World
  readonly actor: Actor
  readonly owner: Actor
  readonly account: AccountId
  /** The actor's view of the owner's account, opened once per case (the revoked case reuses it). */
  mail(): Promise<MailView>
  gw(): Promise<GroupwareView>
  /** The actor's own account. */
  own(): Promise<MailView>
  readonly mailbox: MailboxId
  readonly name: string
  readonly uid: number
  readonly collection: CollectionId
  readonly object: ObjectId
  readonly objectName: string
}

type Op = (x: CaseEnv) => Promise<Outcome | undefined>

const code = (err: unknown): Outcome => {
  if (err instanceof StoreError || err instanceof GroupwareError) {
    if (err.code === 'STORE_NO_PERMISSION' || err.code === 'GW_NO_PERMISSION') return 'refused'
    if (['STORE_NO_MAILBOX', 'GW_NO_COLLECTION', 'GW_NO_OBJECT', 'BLOB_NOT_FOUND'].includes(err.code)) return 'hidden'
  }
  throw err
}

const rightsOn = async (x: CaseEnv): Promise<Rights> => {
  try {
    return await (await x.mail()).myRights(x.mailbox)
  } catch {
    return ''
  }
}
const collectionRights = async (x: CaseEnv): Promise<Rights> => {
  try {
    return (await (await x.gw()).collection(x.collection)).myRights
  } catch {
    return ''
  }
}
const listed = async (x: CaseEnv) => {
  try {
    return (await (await x.mail()).mailboxes()).some((m) => m.id === x.mailbox)
  } catch {
    return false
  }
}
const flagsOf = async (x: CaseEnv, uid = x.uid) =>
  (await collect((await x.w.store.open(x.account)).fetchMeta(x.mailbox, uidSet([uid]), ['flags'], {})))[0]?.flags ?? []
const append = async (x: CaseEnv, flags: string[]) => {
  const v = await x.mail()
  return v.append(x.mailbox, [await input(v, message('new'), flags)], ORIGIN)
}
const appendKeeps =
  (flag: string): Op =>
  async (x) => {
    const { uids } = await append(x, [flag])
    return (await flagsOf(x, uids[0])).includes(flag) ? 'allowed' : 'denied'
  }
const store =
  (flags: string[]): Op =>
  async (x) => {
    await (await x.mail()).store(x.mailbox, uidSet([x.uid]), { op: 'add', flags }, null, ORIGIN)
    return undefined
  }
const ownInbox = async (x: CaseEnv) => {
  const v = await x.own()
  const inbox = (await v.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
  return { v, inbox }
}
const setAcl =
  (rights: string): Op =>
  async (x) => {
    await (await x.mail()).setAcl(x.mailbox, { identifier: COLLEAGUE, rights })
    return undefined
  }
const visibleCollection = async (x: CaseEnv) => {
  try {
    const v = await x.gw()
    return (await v.collections('calendar'))
      .concat(await v.collections('addressbook'))
      .some((c) => c.id === x.collection)
  } catch {
    return false
  }
}
const needs =
  (letters: string): Op =>
  async (x) => {
    const rights = await collectionRights(x)
    if (!hasAnyRight(rights, KNOWN_RIGHTS)) return 'hidden'
    return hasRights(rights, letters) ? 'allowed' : 'refused'
  }
const objectGet: Op = async (x) => {
  const found = await (await x.gw()).getById([x.object], {})
  return found.length ? 'allowed' : 'hidden'
}
const put =
  (spec: { readonly organizer?: string; readonly summary: string; readonly fresh?: boolean }): Op =>
  async (x) => {
    const name = spec.fresh ? `new-${x.name}.ics` : x.objectName
    const e = event({
      uid: spec.fresh ? `new-${x.name}` : x.objectName,
      summary: spec.summary,
      ...(spec.organizer ? { organizer: spec.organizer } : {}),
    })
    await (await x.gw()).put(x.collection, name, e.bytes, e.parsed, {
      precondition: { type: 'none' },
      contentType: 'text/calendar',
      origin: GW_ORIGIN,
    })
    return undefined
  }
const BOB_MAIL = CAST.bob.emails[0]
const PUT_CAL = { precondition: { type: 'none' }, contentType: 'text/calendar', origin: GW_ORIGIN } as const

/** An invitation from carol to alice, with alice's PARTSTAT, through the real codec (RSVP compares parsed events). */
export function invitation(uid: string, partstat: string, summary = 'Planning') {
  const text = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Haraka//sharing kit//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${partstat === 'NEEDS-ACTION' ? '20260101T000000Z' : '20260102T000000Z'}`,
    'DTSTART:20260601T100000Z',
    'DTEND:20260601T110000Z',
    `SUMMARY:${summary}`,
    'ORGANIZER:mailto:carol@t1.example',
    `ATTENDEE;PARTSTAT=${partstat};RSVP=TRUE:mailto:alice@t1.example`,
    'ATTENDEE;PARTSTAT=ACCEPTED:mailto:carol@t1.example',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')
  const bytes = new TextEncoder().encode(text)
  const window = { start: Date.UTC(2025, 0, 1), end: Date.UTC(2028, 0, 1) }
  return { bytes, parsed: groupwareParser.parseObject('calendar', bytes, `${uid}`, { window }) }
}
const sendAs =
  (mode: 'as' | 'on-behalf', hidden: Outcome): Op =>
  async (x) => {
    const r = await x.w.sharing.sendAs(x.actor, CAST[x.account as 'erin'].emails[0] as string)
    if (r.allowed && (r.mode === 'own' || r.mode === mode || r.mode === 'as')) return 'allowed'
    if (hidden === 'refused') return 'refused'
    return (await x.w.sharing.accounts(x.actor)).some((a) => a.account === x.account) ? 'refused' : 'hidden'
  }
const template =
  (letters: string): Op =>
  async (x) => {
    const v = await x.gw().catch(() => null)
    if (!v) return 'hidden'
    const rights = await v.accountRights('calendar')
    if (hasRights(rights, letters)) return 'allowed'
    return hasAnyRight(rights, ACCOUNT_OPENS) ? 'refused' : 'hidden'
  }

/** The store-level operation of each matrix row, as the protocol would make it. Rows without one run only in the protocol suites. */
export const STORE_OPS: Readonly<Record<string, Op>> = {
  'imap.list': async (x) => ((await listed(x)) ? 'allowed' : 'denied'),
  'imap.lsub': async (x) => {
    const v = await x.mail().catch(() => null)
    await v?.subscribe(x.name, true).catch(() => {})
    const found = v && (await v.mailboxes()).find((m) => m.id === x.mailbox)
    return found?.subscribed ? 'allowed' : 'denied'
  },
  'imap.subscribe': async (x) => {
    await (await x.mail()).subscribe(x.name, true)
    return undefined
  },
  'imap.status': async (x) => {
    await (await x.mail()).status(x.mailbox)
    return undefined
  },
  'imap.select': async (x) => {
    await (await x.mail()).select(x.mailbox, {})
    return undefined
  },
  'imap.examine': async (x) => {
    await (await x.mail()).select(x.mailbox, {})
    return undefined
  },
  'imap.select.read-write': async (x) => (hasAnyRight(await rightsOn(x), 'iwte') ? 'allowed' : 'refused'),
  'imap.fetch.seen': async (x) => {
    const v = await x.mail()
    await collect(v.fetchMeta(x.mailbox, uidSet([x.uid]), ['blob'], {}))
    await v.store(x.mailbox, uidSet([x.uid]), { op: 'add', flags: ['\\Seen'] }, null, ORIGIN).catch(code)
    const [m] = await collect(v.fetchMeta(x.mailbox, uidSet([x.uid]), ['flags'], {}))
    return m?.flags?.includes('\\Seen') ? 'allowed' : 'denied'
  },
  'imap.store.seen': store(['\\Seen']),
  'imap.store.deleted': store(['\\Deleted']),
  'imap.store.keyword': store(['\\Flagged', '$Label']),
  'imap.store.mixed': async (x) => {
    await (await x.mail()).store(
      x.mailbox,
      uidSet([x.uid]),
      { op: 'add', flags: ['\\Seen', '\\Flagged'] },
      null,
      ORIGIN,
    )
    return (await flagsOf(x)).includes('\\Flagged') ? 'allowed' : 'denied'
  },
  'imap.append': async (x) => {
    await append(x, [])
    return undefined
  },
  'imap.append.seen': async (x) => {
    const v = await x.mail()
    const { uids } = await append(x, ['\\Seen'])
    const [m] = await collect(v.fetchMeta(x.mailbox, uidSet(uids), ['flags'], {}))
    return m?.flags?.includes('\\Seen') ? 'allowed' : 'denied'
  },
  'imap.append.deleted': appendKeeps('\\Deleted'),
  'imap.append.keyword': appendKeeps('$Label'),
  'imap.copy.into': async (x) => {
    const { v, inbox } = await ownInbox(x)
    const { uids } = await v.append(inbox, [await input(v, message('mine'))], ORIGIN)
    await (await x.mail()).copyFrom(v, inbox, uidSet(uids), x.mailbox, false, ORIGIN)
    return undefined
  },
  'imap.copy.from': async (x) => {
    const { v, inbox } = await ownInbox(x)
    const r = await v.copyFrom(await x.mail(), x.mailbox, uidSet([x.uid]), inbox, false, ORIGIN)
    return r.mapping.length ? 'allowed' : 'denied'
  },
  'imap.move.from': async (x) => {
    const { v, inbox } = await ownInbox(x)
    await v.copyFrom(await x.mail(), x.mailbox, uidSet([x.uid]), inbox, true, ORIGIN)
    return undefined
  },
  'imap.expunge': async (x) => {
    const v = await x.mail()
    await v.store(x.mailbox, uidSet([x.uid]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
    await v.expunge(x.mailbox, null, ORIGIN)
    return undefined
  },
  'imap.close': async (x) => {
    const v = await x.mail()
    await v.store(x.mailbox, uidSet([x.uid]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
    const r = await v.expunge(x.mailbox, null, ORIGIN).catch(() => null)
    return r?.expunged.ranges.length ? 'allowed' : 'denied'
  },
  'imap.create.child': async (x) => {
    await (await x.mail()).createMailbox(`${x.name}/Child`, {}, ORIGIN)
    return undefined
  },
  'imap.delete': async (x) => {
    await (await x.mail()).deleteMailbox(x.mailbox, ORIGIN)
    return undefined
  },
  'imap.rename': async (x) => {
    await (await x.mail()).renameMailbox(x.mailbox, `${x.name}-renamed`, ORIGIN)
    return undefined
  },
  'imap.myrights': async (x) => ((await (await x.mail()).myRights(x.mailbox)) ? 'allowed' : 'hidden'),
  'imap.getacl': async (x) => {
    await (await x.mail()).getAcl(x.mailbox)
    return undefined
  },
  'imap.listrights': async (x) => {
    await (await x.mail()).getAcl(x.mailbox)
    return undefined
  },
  'imap.setacl': setAcl('lr'),
  'imap.setacl.beyond': setAcl('lrw'),
  'imap.deleteacl': async (x) => {
    await (await x.mail()).setAcl(x.mailbox, { identifier: COLLEAGUE, rights: null })
    return undefined
  },
  'imap.metadata.get': async (x) => {
    await (await x.mail()).getMetadata(x.mailbox, ['/shared/comment'], { depth: 0 })
    return undefined
  },
  'imap.metadata.set': async (x) => {
    await (await x.mail()).setMetadata(x.mailbox, [{ name: '/private/comment', value: new TextEncoder().encode('x') }])
    return undefined
  },
  'imap.notify': async (x) => {
    const v = await x.mail().catch(() => null)
    if (!v) return 'denied'
    let seen = false
    const { promise: probed, resolve } = Promise.withResolvers<void>()
    const stop = v.watch({ type: 'selected', mailbox: x.mailbox }, (beacon) => {
      if (beacon.mailbox !== null) seen = true
      else if (beacon.types.includes('metadata')) resolve()
    })
    const owner = await x.w.store.open(x.account)
    await owner.append(x.mailbox, [await input(owner, message('notify'))], ORIGIN)
    // an account-level beacon reaches every watcher, after the append's
    await owner.setMetadata(null, [{ name: '/private/vendor/notify-probe', value: null }])
    await bounded(probed, 'the account-level probe beacon')
    stop()
    return seen ? 'allowed' : 'denied'
  },
  'imap.quotaroot': async (x) => {
    const v = await x.mail()
    await v.status(x.mailbox)
    await v.quota()
    return undefined
  },
  'imap.create.top': async (x) => {
    await (await x.mail()).createMailbox(`top-${x.name}`, {}, ORIGIN)
    return undefined
  },
  'sieve.fileinto': async (x) => {
    const v = await x.mail().catch(() => null)
    const target = v && (await v.postTarget(x.name))
    if (!v || !target) return 'denied'
    await v.append(target, [await input(v, message('filed'))], { protocol: 'deliver', session: null })
    return undefined
  },
  'smtp.from.as': sendAs('as', 'refused'),
  'smtp.from.on-behalf': sendAs('on-behalf', 'refused'),
  'jmap.mailbox.get': async (x) => ((await listed(x)) ? 'allowed' : 'hidden'),
  'jmap.mailbox.sharewith.get': async (x) => {
    if (!(await listed(x))) return 'hidden'
    return (await rightsOn(x)).includes('a') ? 'allowed' : 'denied'
  },
  'jmap.mailbox.sharewith.set': setAcl('lr'),
  'jmap.mailbox.sharewith.beyond': setAcl('w'),
  'jmap.mailbox.rename': async (x) => {
    if (!(await listed(x))) return 'hidden'
    await (await x.mail()).renameMailbox(x.mailbox, `${x.name}-renamed`, ORIGIN)
    return undefined
  },
  'jmap.mailbox.child': async (x) => {
    if (!(await listed(x))) return 'hidden'
    await (await x.mail()).createMailbox(`${x.name}/Child`, {}, ORIGIN)
    return undefined
  },
  'jmap.mailbox.destroy': async (x) => {
    if (!(await listed(x))) return 'hidden'
    await (await x.mail()).deleteMailbox(x.mailbox, ORIGIN)
    return undefined
  },
  'jmap.mailbox.subscribe': async (x) => {
    if (!(await listed(x))) return 'hidden'
    await (await x.mail()).subscribe(x.name, true)
    return undefined
  },
  'jmap.email.query': async (x) => {
    const v = await x.mail().catch(() => null)
    const found = v ? await v.searchAccount([x.mailbox], { key: 'all' }) : []
    return found.some((r) => r.uids.ranges.length) ? 'allowed' : 'denied'
  },
  'jmap.email.get': async (x) => {
    const v = await x.mail().catch(() => null)
    const ids = v && (await v.emailIds(x.mailbox, uidSet([x.uid])).catch(() => null))
    return ids?.size ? 'allowed' : 'hidden'
  },
  'jmap.email.blob': async (x) => {
    const [m] = await collect(
      (await x.w.store.open(x.account)).fetchMeta(x.mailbox, uidSet([x.uid]), ['blob', 'size'], {}),
    )
    const v = await x.mail().catch(() => null)
    if (!v) return 'hidden'
    await v.openPart({ blob: m?.blob as never, start: 0, end: m?.size as number })
    return undefined
  },
  'jmap.email.seen': store(['\\Seen']),
  'jmap.email.keyword': store(['\\Flagged']),
  'jmap.email.add': async (x) => {
    if (!(await listed(x))) return 'hidden'
    await append(x, [])
    return undefined
  },
  'jmap.email.remove': async (x) => {
    const v = await x.mail()
    await v.store(x.mailbox, uidSet([x.uid]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
    await v.expunge(x.mailbox, uidSet([x.uid]), ORIGIN)
    return undefined
  },
  'jmap.email.destroy': async (x) => {
    const v = await x.mail()
    await v.store(x.mailbox, uidSet([x.uid]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
    await v.expunge(x.mailbox, uidSet([x.uid]), ORIGIN)
    return undefined
  },
  'jmap.email.import': async (x) => {
    if (!(await listed(x))) return 'hidden'
    await append(x, [])
    return undefined
  },
  'jmap.email.copy.from': async (x) => {
    const { v, inbox } = await ownInbox(x)
    const source = await x.mail().catch(() => null)
    if (!source) return 'hidden'
    await v.copyFrom(source, x.mailbox, uidSet([x.uid]), inbox, false, ORIGIN).catch((e) => {
      throw code(e) === 'refused' ? new StoreError('STORE_NO_MAILBOX', 'notFound') : e
    })
    return undefined
  },
  'jmap.email.copy.into': async (x) => {
    if (!(await listed(x))) return 'hidden'
    const { v, inbox } = await ownInbox(x)
    const { uids } = await v.append(inbox, [await input(v, message('mine'))], ORIGIN)
    await (await x.mail()).copyFrom(v, inbox, uidSet(uids), x.mailbox, false, ORIGIN)
    return undefined
  },
  'jmap.mailbox.top': async (x) => {
    await (await x.mail()).createMailbox(`top-${x.name}`, {}, ORIGIN)
    return undefined
  },
  'jmap.submission.as': sendAs('as', 'hidden'),
  'jmap.submission.on-behalf': sendAs('on-behalf', 'hidden'),
  'mcp.mail.read': async (x) => STORE_OPS['jmap.email.query']?.(x) as Promise<Outcome>,
  'mcp.mail.send-as': sendAs('as', 'refused'),
  'jmap.calendar.get': async (x) => ((await visibleCollection(x)) ? 'allowed' : 'hidden'),
  'jmap.calendar.sharewith': async (x) => {
    await (await x.gw()).setAcl(x.collection, { identifier: COLLEAGUE, rights: 'lr' }, GW_ORIGIN)
    return undefined
  },
  'jmap.calendar.destroy': async (x) => {
    await (await x.gw()).deleteCollection(x.collection, GW_ORIGIN)
    return undefined
  },
  'jmap.calendar.per-user': async (x) => {
    await (await x.gw()).updateCollection(x.collection, { color: 'red' }, GW_ORIGIN)
    return undefined
  },
  'jmap.event.get': objectGet,
  'jmap.event.create': async (x) => {
    const rights = await collectionRights(x)
    if (!hasAnyRight(rights, KNOWN_RIGHTS)) return 'hidden'
    if (!hasRights(rights, 'iwte')) return 'refused'
    return put({ summary: 'created', fresh: true })(x)
  },
  'jmap.event.update': async (x) => {
    const rights = await collectionRights(x)
    if (!hasAnyRight(rights, KNOWN_RIGHTS)) return 'refused'
    if (!hasRights(rights, 'iwte')) return 'refused'
    return put({ summary: 'changed' })(x)
  },
  'jmap.event.update-own': put({ summary: 'mine', organizer: BOB_MAIL as string }),
  'jmap.event.destroy': async (x) => {
    const rights = await collectionRights(x)
    if (!hasRights(rights, 'iwte')) return 'refused'
    await (await x.gw()).delete(x.collection, x.objectName, { type: 'none' }, GW_ORIGIN)
    return undefined
  },
  'jmap.event.per-user': async (x) => {
    const v = await x.gw().catch(() => null)
    if (!v) return 'refused'
    if (v.isOwner) return 'allowed'
    await v.setPerUser(x.object, { alerts: {} }, GW_ORIGIN).catch((e) => {
      throw code(e) === 'hidden' ? new GroupwareError('GW_NO_PERMISSION', 'forbidden') : e
    })
    return undefined
  },
  'jmap.event.rsvp': async (x) => {
    const v = await x.gw().catch(() => null)
    if (!v) return 'hidden'
    const reply = invitation(x.objectName, 'ACCEPTED')
    await v.put(x.collection, x.objectName, reply.bytes, reply.parsed, PUT_CAL)
    return undefined
  },
  'jmap.availability': async (x) => {
    const v = await x.gw().catch(() => null)
    const busy = v ? await v.freeBusy({ start: Date.UTC(2026, 0, 1), end: Date.UTC(2027, 0, 1) }) : []
    return busy.length ? 'allowed' : 'denied'
  },
  'jmap.calendar.create': async (x) => {
    await (await x.gw()).createCollection({ kind: 'calendar', name: `new-${x.name}` }, GW_ORIGIN)
    return undefined
  },
  'jmap.addressbook.get': async (x) => ((await visibleCollection(x)) ? 'allowed' : 'hidden'),
  'jmap.card.get': objectGet,
  'jmap.card.write': needs('iwte'),
  'jmap.addressbook.sharewith': async (x) => {
    await (await x.gw()).setAcl(x.collection, { identifier: COLLEAGUE, rights: 'lr' }, GW_ORIGIN)
    return undefined
  },
  'jmap.addressbook.destroy': async (x) => {
    await (await x.gw()).deleteCollection(x.collection, GW_ORIGIN)
    return undefined
  },
  'dav.home.list': async (x) => ((await visibleCollection(x)) ? 'allowed' : 'denied'),
  'dav.collection.propfind': needs('r'),
  'dav.object.get': async (x) => {
    await collect((await x.gw()).get(x.collection, [x.objectName], {}))
    return undefined
  },
  'dav.report': async (x) => {
    await (await x.gw()).changesSince({ collection: x.collection }, null, 100)
    return undefined
  },
  'dav.put.new': async (x) => {
    const rights = await collectionRights(x)
    if (!hasAnyRight(rights, KNOWN_RIGHTS)) return 'refused'
    return put({ summary: 'new', fresh: true })(x)
  },
  'dav.put.update': async (x) => {
    if (!hasAnyRight(await collectionRights(x), KNOWN_RIGHTS)) return 'refused'
    return put({ summary: 'changed' })(x)
  },
  'dav.put.own': async (x) => {
    if (!hasAnyRight(await collectionRights(x), KNOWN_RIGHTS)) return 'refused'
    return put({ summary: 'mine', organizer: BOB_MAIL as string })(x)
  },
  'dav.put.per-user': async (x) => STORE_OPS['jmap.event.per-user']?.(x) as Promise<Outcome>,
  'dav.delete.object': async (x) => {
    if (!hasAnyRight(await collectionRights(x), KNOWN_RIGHTS)) return 'refused'
    await (await x.gw()).delete(x.collection, x.objectName, { type: 'none' }, GW_ORIGIN)
    return undefined
  },
  'dav.proppatch.per-user': async (x) => {
    await (await x.gw()).updateCollection(x.collection, { displayName: 'mine' }, GW_ORIGIN)
    return undefined
  },
  'dav.proppatch.owner': async (x) => {
    await (await x.gw()).updateCollection(x.collection, { description: 'owner' }, GW_ORIGIN)
    return undefined
  },
  'dav.delete.collection': async (x) => {
    await (await x.gw()).deleteCollection(x.collection, GW_ORIGIN)
    return undefined
  },
  'dav.acl.read': async (x) => {
    const v = await x.gw().catch(() => null)
    if (!v) return 'refused'
    await v.getAcl(x.collection).catch((e) => {
      throw code(e) === 'hidden' ? new GroupwareError('GW_NO_PERMISSION', 'property 403') : e
    })
    return undefined
  },
  'dav.share': async (x) => {
    // the read preset is `lrs0`; a granter without `s` may hand out only what it holds
    await (await x.gw()).setAcl(x.collection, { identifier: COLLEAGUE, rights: 'lr' }, GW_ORIGIN)
    return undefined
  },
  'dav.card.put': async (x) => {
    if (!hasAnyRight(await collectionRights(x), KNOWN_RIGHTS)) return 'refused'
    const c = card({ fn: 'New', uid: 'new' }, 'new.vcf')
    await (await x.gw()).put(x.collection, 'new.vcf', c.bytes, c.parsed, {
      precondition: { type: 'none' },
      contentType: 'text/vcard',
      origin: GW_ORIGIN,
    })
    return undefined
  },
  'dav.card.get': async (x) => {
    await collect((await x.gw()).get(x.collection, [x.objectName], {}))
    return undefined
  },
  'dav.mkcalendar': async (x) => {
    await (await x.gw()).createCollection({ kind: 'calendar', name: `made-${x.name}` }, GW_ORIGIN)
    return undefined
  },
  'dav.inbox': async (x) => {
    const v = await x.gw().catch(() => null)
    const inbox = v && (await v.collections('calendar')).find((c) => c.role === 'inbox')
    return inbox ? 'allowed' : 'hidden'
  },
  'dav.schedule.reply': template('1'),
  'dav.schedule.invite': template('iw'),
  'dav.freebusy': async (x) => STORE_OPS['jmap.availability']?.(x) as Promise<Outcome>,
}

let serial = 0

/** Builds the case's object, grants what the case says, and returns its environment for `actor`. */
async function setup(
  w: World,
  c: MatrixCase,
  who: Actor,
  grantee: PrincipalId | 'anyone' | null,
): Promise<CaseEnv & { revoke(): Promise<void> }> {
  const n = ++serial
  const template = c.row.kind === 'account'
  const owner = await w.actor(template ? 'erin' : 'alice')
  const account = owner.account as AccountId
  const ownerMail = await w.sharing.openMail(owner, account)
  // RENAME to a sibling needs `k` on the parent: those cases live one level down (DESIGN §6 imap.rename)
  const renames = c.row.id.endsWith('.rename')
  const name = renames ? `case-${n}/box` : `case-${n}`
  let mailbox = '' as MailboxId
  let uid = 0
  let collection = '' as CollectionId
  let object = '' as ObjectId
  let objectName = ''
  const kind = template ? null : c.row.kind
  if (kind === 'mailbox') {
    mailbox = (await ownerMail.createMailbox(name, {}, ORIGIN)).id
    uid = (await ownerMail.append(mailbox, [await input(ownerMail, message(n))], ORIGIN)).uids[0] as number
    await ownerMail.setMetadata(mailbox, [{ name: '/shared/comment', value: new TextEncoder().encode('c') }])
    if (c.row.id === 'imap.deleteacl') await ownerMail.setAcl(mailbox, { identifier: COLLEAGUE, rights: 'lr' })
    const parent = (await ownerMail.mailboxes()).find((m) => m.name === `case-${n}`)
    if (renames && grantee && parent) await ownerMail.setAcl(parent.id, { identifier: grantee, rights: 'k' })
  }
  if (kind === 'calendar' || kind === 'addressbook') {
    const gw = await w.sharing.openGroupware(owner, account)
    const coll = await gw.createCollection({ kind, name }, GW_ORIGIN)
    collection = coll.id
    objectName = kind === 'calendar' ? `e${n}.ics` : `c${n}.vcf`
    const data =
      c.row.id === 'jmap.event.rsvp'
        ? invitation(objectName, 'NEEDS-ACTION')
        : kind === 'calendar'
          ? event({ uid: objectName, organizer: BOB_MAIL as string, start: Date.UTC(2026, 5, 1) })
          : card({ fn: `Card ${n}`, uid: objectName }, objectName)
    const r = await gw.put(collection, objectName, data.bytes, data.parsed, {
      precondition: { type: 'none' },
      contentType: 'text/calendar',
      origin: GW_ORIGIN,
    })
    object = r.id
  }
  const grant = async (rights: Rights | null) => {
    if (grantee === null) return
    if (template) {
      const tkind = c.row.template ?? 'mailbox'
      await w.sharing.setAccountShare(
        owner,
        account,
        rights === null
          ? { grantee, remove: true }
          : { grantee, rights: c.row.template ? { [tkind]: rights } : {}, send: c.send },
      )
      return
    }
    // a destructive operation may have removed the object already
    const gone = (err: unknown) => {
      if (code(err) !== 'hidden') throw err
    }
    if (kind === 'mailbox') await ownerMail.setAcl(mailbox, { identifier: grantee, rights }).catch(gone)
    else
      await (await w.sharing.openGroupware(owner, account))
        .setAcl(collection, { identifier: grantee, rights }, GW_ORIGIN)
        .catch(gone)
  }
  if (c.grant !== null || c.send !== null) await grant(c.grant ?? '')
  let mail: Promise<MailView> | undefined
  let gw: Promise<GroupwareView> | undefined
  return {
    w,
    actor: who,
    owner,
    account,
    mail: () => (mail ??= w.sharing.openMail(who, account)),
    gw: () => (gw ??= w.sharing.openGroupware(who, account)),
    own: () => w.sharing.openMail(who, who.account as AccountId),
    mailbox,
    name,
    uid,
    collection,
    object,
    objectName,
    revoke: () => grant(null),
  }
}

async function outcome(op: Op, x: CaseEnv): Promise<Outcome> {
  try {
    return (await op(x)) ?? 'allowed'
  } catch (err) {
    return code(err)
  }
}

/** Runs one case: the actor, its grant, the operation, and for `revoked` the same again after the owner revokes. */
export async function runCase(w: World, c: MatrixCase, op: Op): Promise<Outcome> {
  const who = await w.actor(
    c.actor === 'owner' ? (c.row.kind === 'account' ? 'erin' : 'alice') : c.actor === 'other-tenant' ? 'dave' : 'bob',
  )
  const grantee =
    c.actor === 'owner' || c.actor === 'none'
      ? null
      : c.actor === 'group'
        ? CAST.team.id
        : c.actor === 'anyone' || c.actor === 'other-tenant'
          ? 'anyone'
          : CAST.bob.id
  const x = await setup(w, c, who, grantee)
  try {
    if (c.actor !== 'revoked') return await outcome(op, x)
    const first = await outcome(op, x)
    assert.equal(first, 'allowed', `${c.row.id}: allowed before the revocation`)
    await x.revoke()
    return await outcome(op, x)
  } finally {
    // every case leaves the owner's account as it found it: no grant reaches the next case
    if (grantee !== null && c.actor !== 'revoked') await x.revoke()
  }
}

/**
 * Every store-level case of `ENFORCEMENT_MATRIX` (docs/reference/sharing.md §6), or of `rows`, against one driver: a
 * slow driver's test files take a share of the rows each and run in parallel.
 */
export function matrixTests(h: SharingHarness, rows: readonly MatrixRow[] = ENFORCEMENT_MATRIX): void {
  const share = rows === ENFORCEMENT_MATRIX ? '' : ` (${[...new Set(rows.map((r) => r.protocol))].join(', ')} rows)`
  describe(`${h.name}: enforcement matrix, store level${share}`, () => {
    let w: World
    before(async () => {
      w = await openWorld(h, { usersMayShareWithAnyone: true })
    })
    after(() => w.close())
    const cases = expandMatrix(rows)
    for (const row of rows) {
      const op = STORE_OPS[row.id]
      if (!op) continue
      it(row.id, async () => {
        const wrong: string[] = []
        for (const c of cases.filter((k) => k.row === row)) {
          const got = await runCase(w, c, op)
          if (!acceptable(c).includes(got))
            wrong.push(
              `${c.actor} (${c.grant ?? c.send ?? '-'}): ${got}, expected ${acceptable(c).join('/')} (${c.expect})`,
            )
        }
        assert.deepEqual(wrong, [])
      })
    }
  })
}
