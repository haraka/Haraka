import type { AccountId, MailboxId, PrincipalId, TenantId, Uid } from '@haraka/core'
import { directoryServiceRef, saslServiceRef } from '@haraka/auth'
import { metadataScriptStore } from '@haraka/sieve'
import {
  type Actor,
  type MailView,
  type SharingService,
  sharingServiceRef,
  type StoreService,
  storeServiceRef,
  uidRange,
} from '@haraka/store'
import { waitFor } from '@haraka/testing'
import { memoryQueue } from '../../../services/deliver/test/support/memory-queue.ts'
import { fixtureSasl } from '../../../protocols/imap/test/support/fixtures.ts'
import { memoryDirectory } from '../../../services/deliver/test/support/directory.ts'
import { PEOPLE, type Who } from '../../../protocols/imap/test/support/sharing.ts'
import { Client, type Started, start } from './support.ts'

const T1 = 't1' as TenantId
const T2 = 't2' as TenantId

/**
 * The sharing cast (packages/protocols/imap/test/support/sharing.ts) behind SMTP and local delivery: a composed server (store +
 * smtp + deliver through createServer) whose directory makes t1.example and t2.example local. Listeners: `submission`
 * (auth required: sender check on by default), `mx` (auth optional: off), `relay` (auth optional, `sender_check =
 * true`), `loose` (auth required, `sender_check = false`).
 */
export interface MailServer {
  readonly started: Started
  readonly store: StoreService
  readonly sharing: SharingService
  actor(who: Who | 'support' | 'full'): Promise<Actor>
  /** The owner's view of its account. */
  own(who: Who | 'support' | 'full'): Promise<MailView>
  port(listener: 'submission' | 'mx' | 'relay' | 'loose'): number
  /** Makes `source` the active Sieve script of `who`'s account. */
  sieve(who: Who | 'support' | 'full', source: string): Promise<void>
  /**
   * One message over SMTP: AUTH as `as` (if given), MAIL, RCPT, DATA. Resolves with the first reply that is not 2xx/3xx,
   * else the reply to the end of DATA.
   */
  send(opts: {
    readonly listener?: 'submission' | 'mx' | 'relay' | 'loose'
    readonly as?: Who
    readonly mailFrom: string
    readonly to: string
    readonly headers: string
  }): Promise<string>
  /** The texts of the messages in `who`'s mailbox `name`, once there are `want`. */
  messages(who: Who | 'support' | 'full', name: string, want?: number): Promise<string[]>
  close(): Promise<void>
}

export async function startMailServer(store: Record<string, unknown> = {}): Promise<MailServer> {
  // the cast of packages/protocols/imap/test/support/sharing.ts, with its domains local and `full`, whose mailbox is full
  const person = (name: string, tenant: TenantId, more: Record<string, unknown> = {}) => ({
    name,
    emails: [`${name}@${tenant}.example`],
    tenant,
    ...more,
  })
  const memory = memoryDirectory({
    principals: [
      person('alice', T1, { quota: { storage: 10 * 1024 * 1024, messages: 1000, mailboxes: null } }),
      person('bob', T1, { memberOf: ['team'] }),
      person('carol', T1),
      person('erin', T1),
      person('dave', T2),
      person('full', T1, { quota: { storage: 1, messages: null, mailboxes: null } }),
      { name: 'team', kind: 'group', emails: [], account: null, tenant: T1, memberOf: ['staff' as PrincipalId] },
      { name: 'staff', kind: 'group', emails: [], account: null, tenant: T1 },
      { name: 'support', kind: 'shared', emails: ['support@t1.example'], tenant: T1 },
    ],
    domains: [
      { name: 't1.example', tenant: T1 },
      { name: 't2.example', tenant: T2 },
    ],
  })
  const directory = {
    ...memory,
    principalByAccount: async (account: AccountId) => memory.principal(account as string as PrincipalId),
  }
  const listener = (auth: string, more: Record<string, unknown> = {}) => ({
    host: '127.0.0.1',
    port: 0,
    tls: 'none',
    auth,
    ...more,
  })
  const started = await start(
    {
      services: ['store', 'smtp', 'deliver'],
      store: {
        main: { driver: 'memory', blob: 'memory', search: 'none' },
        sharing: { users_may_share_with_anyone: true },
        ...store,
      },
      smtp: {
        'listener:submission': listener('required'),
        'listener:mx': listener('optional'),
        'listener:relay': listener('optional', { sender_check: true }),
        'listener:loose': listener('required', { sender_check: false }),
      },
    },
    {
      queue: memoryQueue(),
      services: [
        { ref: directoryServiceRef, impl: directory },
        {
          ref: saslServiceRef,
          impl: fixtureSasl(Object.fromEntries(PEOPLE.map((p) => [p, 'pw'])), { plaintext: true }),
        },
      ],
    },
  )
  const server = started.server
  const storeService = server.services.get(storeServiceRef)
  for (const a of [...PEOPLE, 'support', 'full']) await storeService.ensureAccount(a as AccountId)
  const sharing = server.services.get(sharingServiceRef)
  const scripts = metadataScriptStore(storeService)
  const actor = (who: Who | 'support' | 'full') => sharing.actor(who as string as PrincipalId)
  const port = (name: string) => server.listeners.find((l) => l.name === name)?.port as number

  function messages(who: Who | 'support' | 'full', name: string, want = 1): Promise<string[]> {
    return waitFor(
      async () => {
        const acc = await storeService.open(who as string as AccountId)
        try {
          const box = (await acc.mailboxes()).find((m) => m.name === name)
          if (!box) return want === 0 ? [] : undefined
          if ((await acc.status(box.id)).messages < want) return undefined
          const out: string[] = []
          for await (const page of acc.fetchMeta(
            box.id as MailboxId,
            uidRange(1 as Uid, 0xffffffff as Uid),
            ['blob', 'size'],
            {},
          ))
            for (const m of page) {
              const raw = await acc.openPart({
                blob: m.blob as NonNullable<typeof m.blob>,
                start: 0,
                end: m.size as number,
              })
              out.push(await new Response(raw).text())
            }
          return out
        } finally {
          await acc.close()
        }
      },
      `${want} message(s) in ${name} of ${who}`,
      { intervalMs: 20 },
    )
  }

  return {
    started,
    store: storeService,
    sharing,
    actor,
    own: async (who) => sharing.openMail(await actor(who), who as string as AccountId),
    port,
    async sieve(who, source) {
      const s = await scripts.put(who as string as AccountId, 'main', source)
      await scripts.activate(who as string as AccountId, s.id)
    },
    async send(o) {
      const c = await Client.connect(port(o.listener ?? 'submission'))
      try {
        await c.read()
        await c.send('EHLO client.test')
        if (o.as) {
          const auth = await c.send(`AUTH PLAIN ${Buffer.from(`\0${o.as}\0pw`).toString('base64')}`)
          if (!auth.startsWith('235')) return auth
        }
        for (const cmd of [`MAIL FROM:<${o.mailFrom}>`, `RCPT TO:<${o.to}>`, 'DATA']) {
          const reply = await c.send(cmd)
          if (!/^[23]/.test(reply)) return reply
        }
        c.write(`${o.headers}Message-ID: <${Math.random().toString(36).slice(2)}@client.test>\r\n\r\nbody\r\n.\r\n`)
        return await c.read()
      } finally {
        c.close()
      }
    },
    messages,
    close: () => started.stop(),
  }
}
