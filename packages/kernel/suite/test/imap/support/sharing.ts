import type { AccountId, MailboxId, PrincipalId, Rights, TenantId } from 'haraka/core'
import { directoryServiceRef, saslServiceRef } from '#auth'
import { hasAnyRight, KNOWN_RIGHTS } from 'haraka/core'
import {
  type Actor,
  type MailView,
  type SharingService,
  sharingServiceRef,
  type StoreService,
  storeServiceRef,
  uidSet,
} from '#store'
import type { MatrixCase } from '../../../../../../conformance/sharing/matrix.ts'
import { RawImap } from '../../../../../../conformance/clients/imap-raw.ts'
import { memoryDirectory } from '../../deliver/support/directory.ts'
import { type Started, start, tlsCert, tlsKey } from '../../../../haraka/test/support.ts'
import { fixtureSasl } from './fixtures.ts'

const T1 = 't1' as TenantId
const T2 = 't2' as TenantId

/**
 * The cast of docs/reference/sharing.md §6 in a directory: alice owns the objects, erin the account of the template
 * rows, bob is the grantee (in `team`, inside `staff`), carol a colleague, dave in another tenant, support a shared
 * account. Logins are principal ids and account ids, as `fixtureSasl` makes them.
 */
const person = (name: string, tenant: TenantId, memberOf: string[] = []) => ({
  name,
  emails: [`${name}@${tenant}.example`],
  tenant,
  memberOf: memberOf as PrincipalId[],
})
export const PEOPLE = ['alice', 'bob', 'carol', 'dave', 'erin'] as const
export type Who = (typeof PEOPLE)[number]

export function castDirectory() {
  const memory = memoryDirectory({
    principals: [
      { ...person('alice', T1), quota: { storage: 10 * 1024 * 1024, messages: 1000, mailboxes: null } },
      person('bob', T1, ['team']),
      person('carol', T1),
      person('erin', T1),
      person('dave', T2),
      { name: 'team', kind: 'group', emails: [], account: null, tenant: T1, memberOf: ['staff' as PrincipalId] },
      { name: 'staff', kind: 'group', emails: [], account: null, tenant: T1 },
      { name: 'support', kind: 'shared', emails: ['support@t1.example'], tenant: T1 },
    ],
  })
  return {
    ...memory,
    principalByAccount: async (account: AccountId) => memory.principal(account as string as PrincipalId),
  }
}

/** A composed server (store + IMAP through createServer) with the cast; `password` is everyone's password. */
export interface SharingServer {
  readonly started: Started
  readonly port: number
  readonly store: StoreService
  readonly sharing: SharingService
  actor(who: Who | 'support'): Promise<Actor>
  connect(who: Who): Promise<RawImap>
  close(): Promise<void>
}

export async function startSharingServer(
  store: Record<string, unknown> = {},
  more: {
    readonly services?: readonly string[]
    readonly config?: Record<string, unknown>
    readonly inject?: readonly { readonly ref: never; readonly impl: unknown }[]
  } = {},
): Promise<SharingServer> {
  const users = Object.fromEntries(PEOPLE.map((p) => [p, 'pw']))
  const started = await start(
    {
      services: ['store', 'imap', ...(more.services ?? [])],
      store: {
        main: { driver: 'memory', blob: 'memory', search: 'none' },
        sharing: { users_may_share_with_anyone: true },
        ...store,
      },
      imap: {
        main: { login_requires_tls: false },
        listener: { imap: '127.0.0.1:0', imaps: '127.0.0.1:0' },
      },
      tls: { main: { key: tlsKey.toString(), cert: tlsCert.toString() } },
      ...more.config,
    },
    {
      services: [
        { ref: directoryServiceRef, impl: castDirectory() },
        { ref: saslServiceRef, impl: fixtureSasl(users, { plaintext: true }) },
        ...(more.inject ?? []),
      ],
    },
  )
  const server = started.server
  const storeService = server.services.get(storeServiceRef)
  for (const a of [...PEOPLE, 'support']) await storeService.ensureAccount(a as AccountId)
  const sharing = server.services.get(sharingServiceRef)
  const port = server.listeners.find((l) => l.name === 'imap')?.port as number
  const open = new Set<RawImap>()
  return {
    started,
    port,
    store: storeService,
    sharing,
    actor: (who) => sharing.actor(who as string as PrincipalId),
    async connect(who) {
      const c = new RawImap(port)
      open.add(c)
      void c.closed.then(() => open.delete(c))
      await c.greeting
      const r = await c.run(`LOGIN ${who} pw`)
      if (!/ OK /.test(r.at(-1) as string)) throw new Error(`login ${who}: ${r.join('\n')}`)
      return c
    },
    async close() {
      for (const c of open) c.close()
      await started.stop()
    },
  }
}

/** The tagged result as the matrix writes it: `allowed`, or `NO [CODE]` / `NO` / `BAD`. */
export function wire(lines: readonly string[]): string {
  const last = lines.at(-1) ?? ''
  const m = /^\S+ (OK|NO|BAD)(?: \[([^\] ]+)[^\]]*\])?/.exec(last)
  if (!m) return last
  if (m[1] === 'OK') return 'allowed'
  return m[2] ? `${m[1]} [${m[2]}]` : (m[1] as string)
}

export const quoted = (name: string) => `"${name.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`

export const MESSAGE = (n: number | string) =>
  `From: alice@t1.example\r\nSubject: case ${n}\r\nMessage-ID: <case-${n}@t1.example>\r\n\r\nbody ${n}\r\n`

/** Appends one message through a view (the owner's setup, or the oracle). */
export async function appendVia(view: MailView, mailbox: MailboxId, text: string, flags: string[] = []) {
  const w = view.blobWriter()
  await w.write(Buffer.from(text, 'latin1'))
  const blob = await w.commit()
  return view.append(mailbox, [{ blob, flags: flags as never, internalDate: Date.now() }], {
    protocol: 'imap',
    session: null,
  })
}

/**
 * An actor who knows nothing of the object (none, another tenant, revoked, a grant without a known right) may be told
 * it does not exist whatever the row's refusal (rule 2), and a revoked actor still selected gets NOPERM (RFC 4314
 * §5.1.1): the IMAP reading of the store kit's `acceptable`.
 */
export function acceptable(c: MatrixCase, selects: boolean): readonly string[] {
  const blind =
    c.actor === 'none' ||
    c.actor === 'other-tenant' ||
    c.actor === 'revoked' ||
    (c.grant !== null && !hasAnyRight(c.grant, KNOWN_RIGHTS))
  if (!blind || c.expect === 'allowed') return [c.expect]
  const out = new Set([c.expect, 'NO [NONEXISTENT]', 'NO [TRYCREATE]'])
  if (selects && c.actor === 'revoked') out.add('NO [NOPERM]')
  return [...out]
}

export const flagsOf = async (view: MailView, mailbox: MailboxId, uid: number): Promise<readonly string[]> => {
  for await (const page of view.fetchMeta(mailbox, uidSet([uid]), ['flags'], {}))
    for (const m of page) return m.flags ?? []
  return []
}

export type { Rights }
