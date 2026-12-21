import type { Principal } from '#auth'
import { COLLEAGUE, type CaseEnv, errorOf, type Op, setOutcome } from './cases.ts'
import { CAST, type Json } from './world.ts'

const call = (x: CaseEnv, calls: readonly (readonly [string, Record<string, unknown>, string])[], who = x.who) =>
  x.w.call(who, calls)
const acc = (x: CaseEnv) => ({ accountId: x.account })

/** /get of one id: `allowed` when listed, `notFound`, or the method error. */
const listed = async (x: CaseEnv, method: string, id: string, properties?: string[]): Promise<[string, Json]> => {
  const res = await call(x, [[method, { ...acc(x), ids: [id], ...(properties ? { properties } : {}) }, 'g']])
  const error = errorOf(res)
  if (error) return [error, null]
  const found = res[0][1].list[0]
  return [found ? 'allowed' : 'notFound', found]
}

const update = async (x: CaseEnv, method: string, id: string, patch: Record<string, unknown>, extra = {}) =>
  setOutcome(await call(x, [[method, { ...acc(x), update: { [id]: patch }, ...extra }, 's']]), 'update', id)

const create = async (x: CaseEnv, method: string, obj: Record<string, unknown>, extra = {}) =>
  setOutcome(await call(x, [[method, { ...acc(x), create: { n: obj }, ...extra }, 's']]), 'create', 'n')

const destroy = async (x: CaseEnv, method: string, id: string, extra = {}) =>
  setOutcome(await call(x, [[method, { ...acc(x), destroy: [id], ...extra }, 's']]), 'destroy', id)

/** The actor's own inbox, for the copy rows. */
async function ownInbox(x: CaseEnv): Promise<string> {
  const res = await call(x, [['Mailbox/get', { accountId: x.who.account }, 'm']])
  return res[0][1].list.find((m: Json) => m.role === 'inbox').id
}

/** Submission as the owner's address in the owner's account (send rows): compose in its Drafts, then submit. */
const submit =
  (onBehalf: boolean): Op =>
  async (x) => {
    const ids = await call(x, [['Identity/get', acc(x), 'i']])
    const error = errorOf(ids)
    if (error) return error
    const owner = x.owner.emails[0] as string
    const identity = ids[0][1].list.find((i: Json) => i.email === owner)
    const before = x.w.queue.items.length
    const res = await call(x, [
      [
        'Email/set',
        {
          ...acc(x),
          create: {
            e: {
              mailboxIds: { [x.object]: true },
              from: [{ email: owner }],
              to: [{ email: 'someone@elsewhere.example' }],
              subject: 'as the owner',
              bodyStructure: { type: 'text/plain', partId: 'b' },
              bodyValues: { b: { value: 'hi' } },
            },
          },
        },
        'e',
      ],
      [
        'EmailSubmission/set',
        // without a send right there is no identity of the owner's: any id gets the same refusal
        { ...acc(x), create: { s: { identityId: identity?.id ?? 'none', emailId: '#e' } } },
        's',
      ],
    ])
    const emailError = errorOf(res)
    if (emailError) return emailError
    if (!res[0][1].created?.e) return res[0][1].notCreated.e.type
    const outcome = identity ? setOutcome([res[1]], 'create', 's') : 'forbiddenFrom'
    if (outcome !== 'allowed') return outcome
    const sent = Buffer.from(x.w.queue.items[before]?.body ?? []).toString()
    const sender = /^Sender: (.*)$/m.exec(sent)?.[1]?.trim()
    const isOwner = x.who === x.owner
    // on behalf names the actor as Sender; as the owner it does not
    if (!isOwner && (onBehalf ? sender !== x.who.emails[0] : sender !== undefined)) return `Sender: ${sender}`
    return 'allowed'
  }

const shareWith = (rights: Record<string, boolean>) => ({ [`shareWith/${COLLEAGUE}`]: rights })

/** The JMAP operation of each `jmap.*` row of ENFORCEMENT_MATRIX, answering with the wire result. */
export const JMAP_OPS: Readonly<Record<string, Op>> = {
  'jmap.mailbox.get': async (x) => (await listed(x, 'Mailbox/get', x.object))[0],
  'jmap.mailbox.sharewith.get': async (x) => {
    const [outcome, mb] = await listed(x, 'Mailbox/get', x.object, ['shareWith'])
    if (outcome !== 'allowed') return outcome
    return mb.shareWith === null ? 'shareWith null' : 'allowed'
  },
  'jmap.mailbox.sharewith.set': (x) => update(x, 'Mailbox/set', x.object, shareWith({ mayReadItems: true })),
  'jmap.mailbox.sharewith.beyond': (x) => update(x, 'Mailbox/set', x.object, shareWith({ maySetKeywords: true })),
  'jmap.mailbox.rename': (x) => update(x, 'Mailbox/set', x.object, { name: `Renamed${Math.random()}` }),
  'jmap.mailbox.child': (x) => create(x, 'Mailbox/set', { name: `Child${Math.random()}`, parentId: x.object }),
  'jmap.mailbox.destroy': (x) => destroy(x, 'Mailbox/set', x.object, { onDestroyRemoveEmails: true }),
  'jmap.mailbox.subscribe': (x) => update(x, 'Mailbox/set', x.object, { isSubscribed: false }),
  'jmap.mailbox.top': (x) => create(x, 'Mailbox/set', { name: `Top${Math.random()}`, parentId: null }),
  'jmap.email.query': async (x) => {
    const res = await call(x, [['Email/query', { ...acc(x), filter: { inMailbox: x.object } }, 'q']])
    return errorOf(res) ?? (res[0][1].ids.length ? 'allowed' : 'no ids')
  },
  'jmap.email.get': async (x) => (await listed(x, 'Email/get', x.item, ['subject']))[0],
  'jmap.email.blob': async (x) => {
    const res = await x.w.fetch(x.who, `/jmap/download/${x.account}/${x.blob}/m.eml?accept=message/rfc822`)
    await res.arrayBuffer()
    return res.status === 200 ? 'allowed' : String(res.status)
  },
  'jmap.email.seen': (x) => update(x, 'Email/set', x.item, { 'keywords/$seen': true }),
  'jmap.email.keyword': (x) => update(x, 'Email/set', x.item, { 'keywords/$flagged': true }),
  'jmap.email.add': (x) => update(x, 'Email/set', x.item, { [`mailboxIds/${x.object}`]: true }),
  'jmap.email.remove': (x) => update(x, 'Email/set', x.item, { [`mailboxIds/${x.object}`]: null }),
  'jmap.email.destroy': (x) => destroy(x, 'Email/set', x.item),
  'jmap.email.import': async (x) => {
    const up = await fetch(`${x.w.url}/jmap/upload/${x.account}/`, {
      method: 'POST',
      headers: { authorization: basic(x.who), 'content-type': 'message/rfc822' },
      body: `Subject: imported\r\nMessage-ID: <${Math.random()}@t1.example>\r\n\r\nbody\r\n`,
    })
    if (up.status === 404) return 'accountNotFound'
    const { blobId } = (await up.json()) as { blobId: string }
    const res = await call(x, [
      ['Email/import', { ...acc(x), emails: { n: { blobId, mailboxIds: { [x.object]: true } } } }, 'i'],
    ])
    return setOutcome(res, 'create', 'n')
  },
  // the owner has no other account to copy between: its case is reading the email
  'jmap.email.copy.from': async (x) => {
    if (x.who === x.owner) return (await listed(x, 'Email/get', x.item, ['subject']))[0]
    const own = x.who.account as string
    const inbox = await ownInbox(x)
    const res = await call(x, [
      [
        'Email/copy',
        { fromAccountId: x.account, accountId: own, create: { n: { id: x.item, mailboxIds: { [inbox]: true } } } },
        'c',
      ],
    ])
    return setOutcome(res, 'create', 'n')
  },
  'jmap.email.copy.into': async (x) => {
    if (x.who === x.owner) return update(x, 'Email/set', x.item, { [`mailboxIds/${x.src}`]: true })
    const own = x.who.account as string
    const inbox = await ownInbox(x)
    const made = await call(x, [
      [
        'Email/set',
        {
          accountId: own,
          create: {
            m: {
              mailboxIds: { [inbox]: true },
              subject: 'mine',
              bodyStructure: { type: 'text/plain', partId: 'b' },
              bodyValues: { b: { value: 'x' } },
            },
          },
        },
        'm',
      ],
    ])
    const res = await call(x, [
      [
        'Email/copy',
        {
          fromAccountId: own,
          accountId: x.account,
          create: { n: { id: made[0][1].created.m.id, mailboxIds: { [x.object]: true } } },
        },
        'c',
      ],
    ])
    return setOutcome(res, 'create', 'n')
  },
  'jmap.submission.as': submit(false),
  'jmap.submission.on-behalf': submit(true),

  'jmap.calendar.get': async (x) => (await listed(x, 'Calendar/get', x.object))[0],
  'jmap.calendar.sharewith': (x) => update(x, 'Calendar/set', x.object, shareWith({ mayReadItems: true })),
  'jmap.calendar.destroy': (x) => destroy(x, 'Calendar/set', x.object, { onDestroyRemoveEvents: true }),
  'jmap.calendar.per-user': (x) => update(x, 'Calendar/set', x.object, { color: '#00ff00' }),
  'jmap.calendar.create': (x) => create(x, 'Calendar/set', { name: 'New' }),
  'jmap.event.get': async (x) => (await listed(x, 'CalendarEvent/get', x.item, ['title']))[0],
  'jmap.event.create': (x) =>
    create(x, 'CalendarEvent/set', {
      calendarIds: { [x.object]: true },
      title: 'new',
      start: '2026-06-02T10:00:00',
      timeZone: 'Etc/UTC',
      duration: 'PT1H',
    }),
  'jmap.event.update': (x) => update(x, 'CalendarEvent/set', x.item, { title: 'changed' }),
  'jmap.event.update-own': (x) => update(x, 'CalendarEvent/set', x.item, { title: 'mine' }),
  'jmap.event.destroy': (x) => destroy(x, 'CalendarEvent/set', x.item),
  'jmap.event.per-user': (x) =>
    update(x, 'CalendarEvent/set', x.item, {
      alerts: { a: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT5M' } } },
    }),
  'jmap.event.rsvp': (x) =>
    update(x, 'CalendarEvent/set', x.item, { 'participants/o/participationStatus': 'accepted' }),
  'jmap.availability': async (x) => {
    const res = await call(x, [
      [
        'Principal/getAvailability',
        {
          accountId: x.who.account,
          id: jmapPrincipalIdOf(x.owner),
          utcStart: '2026-01-01T00:00:00Z',
          utcEnd: '2027-01-01T00:00:00Z',
        },
        'a',
      ],
    ])
    return errorOf(res) ?? (res[0][1].list.length ? 'allowed' : 'no busy periods')
  },
  'jmap.addressbook.get': async (x) => (await listed(x, 'AddressBook/get', x.object))[0],
  'jmap.card.get': async (x) => (await listed(x, 'ContactCard/get', x.item))[0],
  'jmap.card.write': (x) => update(x, 'ContactCard/set', x.item, { name: { full: 'Changed' } }),
  'jmap.addressbook.sharewith': (x) => update(x, 'AddressBook/set', x.object, shareWith({ mayRead: true })),
  'jmap.addressbook.destroy': (x) => destroy(x, 'AddressBook/set', x.object, { onDestroyRemoveContents: true }),
}

const jmapPrincipalIdOf = (p: Principal) => `P${Buffer.from(p.id, 'utf8').toString('base64url')}`
const basic = (who: Principal) => `Basic ${Buffer.from(`${who.name}:pw-${who.id}`).toString('base64')}`
export { CAST }

const moveBack = (x: CaseEnv, id: string, parentId: string | undefined) =>
  x.w.call(x.owner, [['FileNode/set', { accountId: x.account, update: { [id]: { parentId } } }, 'b']])

const listedFile = async (x: CaseEnv, id: string, properties: string[]): Promise<[string, Json]> =>
  listed(x, 'FileNode/get', id, properties)

/** The operation of each `jmap.filenode.*` row of FILES_MATRIX. */
export const JMAP_FILES_OPS: Readonly<Record<string, Op>> = {
  'jmap.filenode.get': async (x) => (await listedFile(x, x.object, ['name']))[0],
  'jmap.filenode.get.content': async (x) => {
    const [outcome, node] = await listedFile(x, x.object, ['name', 'created'])
    if (outcome !== 'allowed') return outcome
    return node.created === null ? 'properties null' : 'allowed'
  },
  'jmap.filenode.query': async (x) => {
    const res = await call(x, [['FileNode/query', { ...acc(x), filter: { parentId: x.object } }, 'q']])
    return errorOf(res) ?? (res[0][1].ids.length ? 'allowed' : 'no ids')
  },
  'jmap.filenode.blob': async (x) => {
    const res = await x.w.fetch(x.who, `/jmap/download/${x.account}/${x.blob}/item.txt`)
    await res.arrayBuffer()
    return res.status === 200 ? 'allowed' : String(res.status)
  },
  'jmap.filenode.create': (x) =>
    create(x, 'FileNode/set', { '@type': 'Directory', parentId: x.object, name: `New${Math.random()}` }),
  'jmap.filenode.content': (x) => update(x, 'FileNode/set', x.item, { blobId: x.files?.other }),
  'jmap.filenode.rename': (x) => update(x, 'FileNode/set', x.item, { name: `Renamed${Math.random()}.txt` }),
  'jmap.filenode.move.in': async (x) => {
    const mover = x.files?.mover as string
    const outcome = await update(x, 'FileNode/set', mover, { parentId: x.object })
    // the owner puts the node back, so the revoked case tries the same move again
    if (outcome === 'allowed') await moveBack(x, mover, x.files?.src)
    return outcome
  },
  'jmap.filenode.move.out': async (x) => {
    const outcome = await update(x, 'FileNode/set', x.item, { parentId: x.files?.dest })
    if (outcome === 'allowed') await moveBack(x, x.item, x.object)
    return outcome
  },
  'jmap.filenode.destroy': (x) => destroy(x, 'FileNode/set', x.item),
  'jmap.filenode.copy.from': async (x) => {
    const res = await call(x, [
      [
        'FileNode/copy',
        {
          fromAccountId: x.account,
          accountId: x.who.account,
          create: { n: { id: x.item, parentId: null, name: `Copy${Math.random()}.txt` } },
        },
        'c',
      ],
    ])
    return setOutcome(res, 'create', 'n')
  },
  'jmap.filenode.copy.into': async (x) => {
    const res = await call(x, [
      [
        'FileNode/copy',
        {
          fromAccountId: x.who.account,
          accountId: x.account,
          create: { n: { id: x.files?.ownFile, parentId: x.object, name: `In${Math.random()}.txt` } },
        },
        'c',
      ],
    ])
    return setOutcome(res, 'create', 'n')
  },
  'jmap.filenode.sharewith.get': async (x) => {
    const [outcome, node] = await listedFile(x, x.object, ['shareWith'])
    if (outcome !== 'allowed') return outcome
    return node.shareWith === null ? 'shareWith null' : 'allowed'
  },
  'jmap.filenode.sharewith.set': (x) => update(x, 'FileNode/set', x.object, shareWith({ mayRead: true })),
  'jmap.filenode.sharewith.beyond': (x) => update(x, 'FileNode/set', x.object, shareWith({ mayModifyContent: true })),
}
