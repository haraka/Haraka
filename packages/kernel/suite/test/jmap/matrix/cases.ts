import type { Principal } from '#auth'
import type { AccountId, Grantee, MailboxId, PrincipalId, Rights, ShareKind } from 'haraka/core'
import { hasAnyRight, KNOWN_RIGHTS } from 'haraka/core'
import type { Actor } from '#store'
import type { MatrixCase, MatrixRow } from '../../../../../../conformance/sharing/matrix.ts'
import { jmapPrincipalId } from '../../../src/jmap/index.ts'
import { CAST, type Json, type MatrixWorld, person, T1 } from './world.ts'

/** One case's fixture: a fresh owner (so no grant of an earlier case reaches it), its objects, the acting user. */
export interface CaseEnv {
  readonly w: MatrixWorld
  readonly case: MatrixCase
  /** Who acts: the owner, bob, or dave (another tenant). */
  readonly who: Principal
  readonly owner: Principal
  readonly account: AccountId
  /** The mailbox, calendar or address book under test. */
  object: string
  /** Its email, event or card. */
  item: string
  /** The email's blob. */
  blob: string
  /** A second mailbox: `jmap.email.add` and `.remove` move the email between it and the one under test. */
  src: string
  /** Files rows: the fixture's other nodes. */
  files?: { other: string; mover: string; src: string; dest: string; ownFile: string }
  /** The grant the case names (bob, the team group, anyone) or null. */
  readonly grantee: Grantee | null
  /** Writes (or, with null, removes) the case's grant. */
  grant(rights: Rights | null): Promise<void>
}

export type Op = (x: CaseEnv) => Promise<string>

/** The wire answer of a one-call JMAP response: the method error's type, else null. */
export const errorOf = (res: Json[]): string | null => (res[0]?.[0] === 'error' ? res[0][1].type : null)

/** What a /set answered for one id: `allowed`, the SetError type, or the method error's type. */
export function setOutcome(res: Json[], kind: 'create' | 'update' | 'destroy', id: string): string {
  const error = errorOf(res)
  if (error) return error
  const r = res[0][1]
  if (kind === 'create') return r.created?.[id] ? 'allowed' : (r.notCreated?.[id]?.type ?? 'missing')
  if (kind === 'update') return r.updated && id in r.updated ? 'allowed' : (r.notUpdated?.[id]?.type ?? 'missing')
  return r.destroyed?.includes(id) ? 'allowed' : (r.notDestroyed?.[id]?.type ?? 'missing')
}

/** Rights in the case's grant reveal nothing (rule 2): the actor knows nothing in the owner's account. */
export const isBlind = (c: MatrixCase) =>
  c.actor === 'none' ||
  c.actor === 'other-tenant' ||
  c.actor === 'revoked' ||
  (c.grant !== null && !hasAnyRight(c.grant, KNOWN_RIGHTS))

/**
 * What the wire may answer. An actor who knows nothing in the owner's account gets RFC 8620's `accountNotFound` for
 * every call there, the account answering as a missing one; that is the row's `hidden` answer one level up.
 */
export function acceptable(c: MatrixCase): readonly string[] {
  if (c.expect === 'allowed' || !isBlind(c)) return [c.expect]
  return [c.expect, 'accountNotFound', 'fromAccountNotFound', 'tool error accountNotFound']
}

let serial = 0

const kindOf = (row: MatrixRow): ShareKind => (row.kind === 'account' ? (row.template ?? 'mailbox') : row.kind)

/** Builds the case's owner and object as the owner would (JMAP for groupware, delivery for mail), then grants. */
export async function setup(w: MatrixWorld, c: MatrixCase): Promise<CaseEnv> {
  const n = ++serial
  const owner = w.directory.add(person(`o${n}`, T1))
  const account = owner.account as AccountId
  const ownerActor = await w.sharing.actor(owner.id)
  const who = c.actor === 'owner' ? owner : c.actor === 'other-tenant' ? CAST.dave : CAST.bob
  const grantee: Grantee | null =
    c.actor === 'owner' || c.actor === 'none'
      ? null
      : c.actor === 'group'
        ? CAST.team.id
        : c.actor === 'anyone' || c.actor === 'other-tenant'
          ? 'anyone'
          : CAST.bob.id
  const x: CaseEnv = {
    w,
    case: c,
    who,
    owner,
    account,
    object: '',
    item: '',
    blob: '',
    src: '',
    grantee,
    grant: async () => {},
  }
  const kind = kindOf(c.row)
  if (c.row.kind === 'account') {
    // the account must exist for a template to be written
    await (await w.sharing.openMail(ownerActor, account)).close()
    x.grant = async (rights) => {
      if (grantee === null) return
      await w.sharing.setAccountShare(
        ownerActor,
        account,
        rights === null
          ? { grantee, remove: true }
          : { grantee, rights: c.row.template && rights !== null ? { [c.row.template]: rights } : {}, send: c.send },
      )
    }
    if (c.row.send) await sendFixture(w, x, ownerActor)
  } else if (kind === 'mailbox') await mailFixture(w, x, ownerActor)
  else if (kind === 'files') await filesFixture(w, x, ownerActor)
  else await groupwareFixture(w, x, kind)
  if (c.grant !== null || c.send !== null) await x.grant(c.grant ?? '')
  return x
}

/** A mailbox `Case` with one message, and `Src` (granted read to the case's grantee) for the mailboxIds rows. */
async function mailFixture(w: MatrixWorld, x: CaseEnv, ownerActor: Actor) {
  const view = await w.sharing.openMail(ownerActor, x.account)
  try {
    const mb = await view.createMailbox(`Case${x.owner.id}`, {}, { protocol: 'imap', session: null })
    const src = await view.createMailbox(`Src${x.owner.id}`, {}, { protocol: 'imap', session: null })
    const writer = view.blobWriter()
    await writer.write(
      Buffer.from(
        `From: Carol <carol@t1.example>\r\nTo: ${x.owner.emails[0]}\r\nSubject: case\r\nMessage-ID: <${x.owner.id}@t1.example>\r\n\r\nhello\r\n`,
      ),
    )
    const blob = await writer.commit()
    const row = x.case.row.id
    const into = row === 'jmap.email.add' ? src.id : mb.id
    await view.append(into, [{ blob, flags: [], internalDate: Date.now() }], { protocol: 'deliver', session: null })
    if (row === 'jmap.email.remove')
      await view.copy(into, { ranges: [[1, 1]] }, src.id, false, { protocol: 'imap', session: null })
    x.object = mb.id
    x.src = src.id
    const found = await w.call(x.owner, [
      ['Email/query', { accountId: x.account, filter: { inMailbox: into } }, 'q'],
      ['Email/get', { accountId: x.account, '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' } }, 'g'],
    ])
    x.item = found[1][1].list[0].id
    x.blob = found[1][1].list[0].blobId
    // not under test: the second mailbox is readable to the case's grantee, and RENAME needs `k` where the new name
    // goes (DESIGN §6 imap.rename: the account template has k)
    const moves = row === 'jmap.email.add' || row === 'jmap.email.remove'
    const renames = row.endsWith('.rename')
    if (x.grantee && moves) await view.setAcl(src.id, { identifier: x.grantee, rights: 'lrte' })
    if (x.grantee && renames)
      await w.sharing.setAccountShare(ownerActor, x.account, {
        grantee: x.grantee,
        rights: { mailbox: 'k' },
        send: null,
      })
    x.grant = async (rights) => {
      if (x.grantee === null) return
      const owner = await w.sharing.openMail(ownerActor, x.account)
      try {
        if (rights === null && moves) await owner.setAcl(src.id, { identifier: x.grantee, rights: null })
        if (rights === null && renames)
          await w.sharing.setAccountShare(ownerActor, x.account, { grantee: x.grantee, remove: true })
        await owner
          .setAcl(mb.id, rights === null ? { identifier: x.grantee, rights: null } : { identifier: x.grantee, rights })
          .catch((err) => {
            // a destructive operation removed the mailbox already
            if ((err as { code?: string }).code !== 'STORE_NO_MAILBOX') throw err
          })
      } finally {
        await owner.close()
      }
    }
  } finally {
    await view.close()
  }
}

/** Uploads bytes into `account` as `who` and returns the blob id. */
async function upload(w: MatrixWorld, who: Principal, account: string, text: string): Promise<string> {
  const res = await fetch(`${w.url}/jmap/upload/${account}/`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${who.name}:pw-${who.id}`).toString('base64')}`,
      'content-type': 'text/plain',
    },
    body: text,
  })
  return ((await res.json()) as Json).blobId
}

/**
 * A directory `Case` with a file in it and a second file (the case's `other` blob), a `Src` directory with a file to
 * move in and a `Dest` directory to move out to (both readable and writable to the grantee, so only the right under
 * test varies), and a file in the owner's and in the actor's own account for the copy rows.
 */
async function filesFixture(w: MatrixWorld, x: CaseEnv, ownerActor: Actor) {
  const make = async (who: Principal, create: Record<string, unknown>) => {
    const res = await w.call(who, [['FileNode/set', { accountId: who.account, create }, 's']])
    const ids = Object.fromEntries(Object.entries(res[0][1].created ?? {}).map(([k, v]) => [k, (v as Json).id]))
    if (Object.keys(ids).length !== Object.keys(create).length)
      throw new Error(`fixture failed: ${JSON.stringify(res)}`)
    return ids as Record<string, string>
  }
  const owner = x.owner
  const [a, b, c] = [
    await upload(w, owner, x.account, 'item'),
    await upload(w, owner, x.account, 'other'),
    await upload(w, owner, x.account, 'mover'),
  ]
  const dirs = await make(owner, {
    object: { '@type': 'Directory', parentId: null, name: 'Case' },
    src: { '@type': 'Directory', parentId: null, name: 'Src' },
    dest: { '@type': 'Directory', parentId: null, name: 'Dest' },
  })
  const files = await make(owner, {
    item: { '@type': 'File', parentId: dirs.object, name: 'item.txt', blobId: a },
    other: { '@type': 'File', parentId: dirs.object, name: 'other.txt', blobId: b },
    mover: { '@type': 'File', parentId: dirs.src, name: 'mover.txt', blobId: c },
    own: { '@type': 'File', parentId: null, name: 'own.txt', blobId: await upload(w, owner, x.account, 'own') },
  })
  x.object = dirs.object as string
  x.item = files.item as string
  x.blob = a
  x.files = {
    other: b,
    mover: files.mover as string,
    src: dirs.src as string,
    dest: dirs.dest as string,
    ownFile: files.own as string,
  }
  if (x.who !== owner) {
    // the actor's own file, for the copy rows
    const mine = await make(x.who, {
      f: {
        '@type': 'File',
        parentId: null,
        name: `mine-${x.owner.id}.txt`,
        blobId: await upload(w, x.who, x.who.account as string, 'mine'),
      },
    })
    x.files.ownFile = mine.f as string
  }
  const view = await w.sharing.openFiles(ownerActor, x.account)
  const origin = { protocol: 'jmap', principal: null, session: null } as const
  const subject = x.grantee
  const row = x.case.row.id
  // not under test: the move rows read and delete in `Src` and write into `Dest`; no other row gives the actor them
  if (subject && row === 'jmap.filenode.move.in')
    await view.setAcl(dirs.src as never, { identifier: subject, rights: 'lrx' }, origin)
  if (subject && row === 'jmap.filenode.move.out')
    await view.setAcl(dirs.dest as never, { identifier: subject, rights: 'li' }, origin)
  // an unshared directory has no shareWith to read
  if (row === 'jmap.filenode.sharewith.get')
    await view.setAcl(dirs.object as never, { identifier: CAST.carol.id, rights: 'lr' }, origin)
  x.grant = async (rights) => {
    if (x.grantee === null) return
    const owned = await w.sharing.openFiles(ownerActor, x.account)
    await owned
      .setAcl(
        x.object as never,
        rights === null ? { identifier: x.grantee, rights: null } : { identifier: x.grantee, rights },
        origin,
      )
      .catch((err) => {
        if ((err as { code?: string }).code !== 'FILES_NO_NODE') throw err
      })
  }
}

/** A calendar with one event (organized by bob, the owner an attendee) or an address book with one card. */
async function groupwareFixture(w: MatrixWorld, x: CaseEnv, kind: ShareKind) {
  // bob organizes only the event of the mayWriteOwn row; the others are carol's, with the owner invited
  const organizer = (x.case.row.id === 'jmap.event.update-own' ? CAST.bob : CAST.carol).emails[0] as string
  const me = x.owner.emails[0] as string
  const res =
    kind === 'calendar'
      ? await w.call(x.owner, [
          ['Calendar/set', { accountId: x.account, create: { c: { name: 'Case' } } }, 'c'],
          [
            'CalendarEvent/set',
            {
              accountId: x.account,
              create: {
                e: {
                  calendarIds: { '#c': true },
                  title: 'case',
                  start: '2026-06-01T10:00:00',
                  timeZone: 'Etc/UTC',
                  duration: 'PT1H',
                  organizerCalendarAddress: `mailto:${organizer}`,
                  participants: {
                    b: { calendarAddress: `mailto:${organizer}`, roles: { owner: true, attendee: true } },
                    o: {
                      calendarAddress: `mailto:${me}`,
                      roles: { attendee: true },
                      participationStatus: 'needs-action',
                    },
                  },
                },
              },
            },
            'e',
          ],
        ])
      : await w.call(x.owner, [
          ['AddressBook/set', { accountId: x.account, create: { c: { name: 'Case' } } }, 'c'],
          [
            'ContactCard/set',
            {
              accountId: x.account,
              create: { e: { addressBookIds: { '#c': true }, name: { full: 'Case Card' } } },
            },
            'e',
          ],
        ])
  x.object = res[0][1].created.c.id
  x.item = res[1][1].created?.e?.id
  if (!x.item) throw new Error(`fixture failed: ${JSON.stringify(res)}`)
  const ownerActor = await w.sharing.actor(x.owner.id)
  x.grant = async (rights) => {
    if (x.grantee === null) return
    const gw = await w.sharing.openGroupware(ownerActor, x.account)
    try {
      await gw
        .setAcl(
          x.object as never,
          rights === null ? { identifier: x.grantee, rights: null } : { identifier: x.grantee, rights },
          { via: 'jmap', session: null, principal: null },
        )
        .catch((err) => {
          if ((err as { code?: string }).code !== 'GW_NO_COLLECTION') throw err
        })
    } finally {
      await gw.close()
    }
  }
}

/**
 * Send rows: besides the send right the grantee may write in the owner's Drafts, where the message is composed (the
 * right under test is the send right; `none` gets neither).
 */
async function sendFixture(w: MatrixWorld, x: CaseEnv, ownerActor: Actor) {
  const view = await w.sharing.openMail(ownerActor, x.account)
  try {
    const drafts = (await view.mailboxes()).find((m) => m.specialUse.includes('\\Drafts')) as { id: MailboxId }
    x.object = drafts.id
    const share = x.grant
    x.grant = async (rights) => {
      await share(rights)
      if (x.grantee === null) return
      const owner = await w.sharing.openMail(ownerActor, x.account)
      try {
        await owner.setAcl(
          drafts.id,
          rights === null ? { identifier: x.grantee, rights: null } : { identifier: x.grantee, rights: 'lri' },
        )
      } finally {
        await owner.close()
      }
    }
  } finally {
    await view.close()
  }
}

/** Runs one case: the operation, and for `revoked` the same again after the owner revokes. */
export async function runCase(w: MatrixWorld, c: MatrixCase, op: Op): Promise<{ got: string; first?: string }> {
  const x = await setup(w, c)
  if (c.actor !== 'revoked') return { got: await op(x) }
  const first = await op(x)
  await x.grant(null)
  return { got: await op(x), first }
}

export const COLLEAGUE = jmapPrincipalId(CAST.carol.id as PrincipalId)
