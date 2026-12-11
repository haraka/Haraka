import type { DirectoryBackend } from '@haraka/auth'
import { directoryServiceRef } from '@haraka/auth'
import {
  type AccountId,
  clockServiceRef,
  type Grantee,
  type PrincipalId,
  type Rights,
  type TenantId,
} from 'haraka/core'
import type { CollectionKind } from 'haraka-suite/groupware'
import { type Actor, type SendRight, type SharingService, sharingServiceRef } from 'haraka-suite/store'
import { memoryDirectory } from '../../../services/deliver/test/support/directory.ts'
import { type Started, start } from '../../../kernel/haraka/test/support.ts'
import { parseXml, type XmlElement } from '@haraka/dav'
import { FIXED_NOW } from './support.ts'

const T1 = 't1' as TenantId
const T2 = 't2' as TenantId

/**
 * The sharing cast (as conformance/sharing): alice owns objects and erin her account (template rows), bob is the
 * grantee (in `team`, which is in `staff`), carol a colleague, dave in another tenant.
 */
export const PEOPLE = ['alice', 'bob', 'carol', 'dave', 'erin'] as const
export type Who = (typeof PEOPLE)[number]

export const email = (who: string) => `${who}@${who === 'dave' ? 't2' : 't1'}.example`

export function sharingDirectory(): DirectoryBackend {
  const person = (name: Who, memberOf: string[] = []) => ({
    name,
    displayName: name[0]?.toUpperCase() + name.slice(1),
    emails: [email(name)],
    account: name as AccountId,
    tenant: name === 'dave' ? T2 : T1,
    memberOf: memberOf as PrincipalId[],
  })
  const memory = memoryDirectory({
    principals: [
      person('alice'),
      person('bob', ['team']),
      person('carol'),
      person('dave'),
      person('erin'),
      { name: 'team', kind: 'group', emails: [], account: null, tenant: T1, memberOf: ['staff' as PrincipalId] },
      { name: 'staff', kind: 'group', emails: [], account: null, tenant: T1 },
    ],
  })
  const all = ['alice', 'bob', 'carol', 'dave', 'erin', 'team', 'staff'] as PrincipalId[]
  return {
    ...memory,
    admin: {
      listPrincipals: async (q: { tenant: TenantId | null; search?: string; limit?: number }) => {
        const items = []
        for (const id of all) {
          const p = await memory.principal(id)
          const found = !q.search || [p?.name, ...(p?.emails ?? [])].some((v) => v?.includes(q.search as string))
          if (p && p.tenant === q.tenant && found)
            items.push(id === 'team' ? { ...p, members: ['bob' as PrincipalId] } : p)
        }
        return { items: items.slice(0, q.limit), next: null }
      },
    } as unknown as DirectoryBackend['admin'],
    principalByAccount: async (account) => memory.principal(account as string as PrincipalId),
    verifyPassword: async (_id, password) =>
      ({ ok: password === 'secret' }) as Awaited<ReturnType<DirectoryBackend['verifyPassword']>>,
  }
}

export interface SharingServer {
  readonly s: Started
  readonly sharing: SharingService
  actor(who: Who): Promise<Actor>
  /** One request as `who` (Basic). */
  dav(who: Who, method: string, path: string, body?: string, headers?: Record<string, string>): Promise<Response>
  /** A multistatus body, parsed; throws on another status. */
  multistatus(
    who: Who,
    method: string,
    path: string,
    body: string,
    headers?: Record<string, string>,
  ): Promise<XmlElement>
  /** The owner's collection id by name. */
  collectionId(owner: Who, kind: CollectionKind, name: string): Promise<string>
  /** Sets (null: removes) a grantee's entry on the owner's collection. */
  grant(owner: Who, kind: CollectionKind, name: string, grantee: Grantee, rights: Rights | null): Promise<void>
  /** Sets (null: removes) a grantee's account share. */
  share(
    owner: Who,
    grantee: Grantee,
    rights: Partial<Record<CollectionKind, Rights>> | null,
    send?: SendRight | null,
  ): Promise<void>
  stop(): Promise<void>
}

/** A real server (createServer) with the store, DAV and the sharing cast's directory. */
export async function sharingServer(store: Record<string, unknown> = {}): Promise<SharingServer> {
  const s = await start(
    {
      services: ['store', '@haraka/dav'],
      store: {
        main: { driver: 'memory', blob: 'memory', search: 'none' },
        sharing: { freebusy: 'none', users_may_share_with_anyone: true },
        ...store,
      },
      dav: { main: { allow_insecure: true }, limits: { max_collections: 100000 } },
    },
    {
      services: [
        { ref: directoryServiceRef, impl: sharingDirectory() },
        { ref: clockServiceRef, impl: { now: () => FIXED_NOW, monotonic: () => performance.now() } },
      ],
    },
  )
  const sharing = s.server.services.get(sharingServiceRef)
  const actor = (who: Who) => sharing.actor(who as string as PrincipalId)
  const dav: SharingServer['dav'] = (who, method, path, body, headers = {}) =>
    fetch(`http://127.0.0.1:${s.http}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        authorization: `Basic ${Buffer.from(`${email(who)}:secret`).toString('base64')}`,
        ...(body !== undefined && { 'content-type': headers['content-type'] ?? 'application/xml' }),
        ...headers,
      },
      ...(body !== undefined && { body }),
    })
  const view = async (owner: Who) => sharing.openGroupware(await actor(owner), owner as string as AccountId)
  const collectionId = async (owner: Who, kind: CollectionKind, name: string) => {
    const c = await (await view(owner)).collectionByName(kind, name)
    if (!c) throw new Error(`no ${kind} ${name} of ${owner}`)
    return c.id
  }
  return {
    s,
    sharing,
    actor,
    dav,
    async multistatus(who, method, path, body, headers = {}) {
      const res = await dav(who, method, path, body, headers)
      const text = await res.text()
      if (res.status !== 207) throw new Error(`${method} ${path}: ${res.status} ${text}`)
      return parseXml(text)
    },
    collectionId,
    async grant(owner, kind, name, grantee, rights) {
      const id = await collectionId(owner, kind, name)
      await (await view(owner)).setAcl(id as never, { identifier: grantee, rights } as never, {
        via: 'admin',
        session: null,
        principal: null,
      })
    },
    async share(owner, grantee, rights, send = null) {
      await sharing.setAccountShare(
        await actor(owner),
        owner as string as AccountId,
        rights === null ? { grantee, remove: true } : { grantee, rights, send },
      )
    },
    stop: () => s.stop(),
  }
}

/** A one-event iCalendar object starting 2026-06-01 10:00Z. */
export function ics(
  uid: string,
  o: { summary?: string; organizer?: string; attendees?: readonly [string, string][]; alarm?: string } = {},
): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20260101T000000Z',
    'DTSTART:20260601T100000Z',
    'DTEND:20260601T110000Z',
    `SUMMARY:${o.summary ?? 'Meeting'}`,
    ...(o.organizer ? [`ORGANIZER:mailto:${o.organizer}`] : []),
    ...(o.attendees ?? []).map(([who, partstat]) => `ATTENDEE;PARTSTAT=${partstat}:mailto:${who}`),
    ...(o.alarm
      ? ['BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${o.alarm}`, `TRIGGER:-PT${o.alarm.length}M`, 'END:VALARM']
      : []),
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')
}
