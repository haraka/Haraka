import { test as base } from '@playwright/test'
import { suiteState } from './kit.ts'

/** Imported by a computed path so this Playwright program (DOM types) does not type-check the server packages. */
const server = '../../../test/webmail/support/suite-server.ts'

// biome-ignore lint/suspicious/noExplicitAny: JMAP and admin API answers, read loosely by the tests
export type Json = Record<string, any>

interface SuiteModule {
  startSuiteServer(
    files?: Readonly<Record<string, string>>,
  ): Promise<{ base: string; root: string; stop(): Promise<void> }>
  jmap(base: string, calls: unknown[]): Promise<[string, Record<string, unknown>, string][]>
  loopbackTls(): Promise<{ files: Record<string, string>; remove(): Promise<void> }>
}
const load = (): Promise<SuiteModule> => import(server) as Promise<SuiteModule>

export const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }
export const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }
export const OPERATOR = { username: 'admin@suite.test', password: 'admin-dev-password' }

export interface MailSpec {
  /** A mailbox role (`inbox`, `trash`, ...) or a name made with `mailbox()`; default the Inbox. */
  readonly box?: string
  readonly from?: string
  readonly to?: string[]
  readonly cc?: string[]
  readonly subject: string
  readonly text?: string
  readonly html?: string
  readonly at: string
  readonly seen?: boolean
  readonly flagged?: boolean
  readonly messageId?: string
  readonly inReplyTo?: string
  readonly attach?: { name: string; type: string; body: string }
}

export interface Suite {
  readonly base: string
  readonly root: string
  call(calls: unknown[]): Promise<[string, Json, string][]>
  /** JMAP calls as another user (mail, submission and principals capabilities). */
  callAs(user: { username: string; password: string }, calls: unknown[]): Promise<[string, Json, string][]>
  /** Creates mail as alice, in the order given; returns the JMAP ids by subject. */
  mail(specs: readonly MailSpec[]): Promise<Record<string, string>>
  mailbox(name: string, parent?: string): Promise<string>
  boxes(): Promise<Record<string, string>>
  /** The JMAP account id of a user. */
  accountId(user: { username: string; password: string }): Promise<string>
  /** A call of the admin API as the operator; returns the JSON answer. */
  admin(method: string, path: string, body?: unknown): Promise<Json>
  /** Makes the other account's sign-in, as the browser would, and returns its `Cookie` header. */
  cookie(user: { username: string; password: string }): Promise<string>
}

/**
 * Starts this file's own suite server (config files overridden by `files`) before its tests and stops it after.
 * `prepare` runs once after start (seeding); the test's baseURL follows the server.
 */
export function useSuite(
  options: {
    files?:
      | Readonly<Record<string, string>>
      | (() => Promise<{ files: Record<string, string>; remove(): Promise<void> }>)
    prepare?: (suite: Suite) => Promise<void>
  } = {},
): Suite {
  let stop: () => Promise<void> = async () => {}
  let remove: () => Promise<void> = async () => {}
  const live: { suite?: Suite } = {}
  const get = (): Suite => {
    if (live.suite === undefined) throw new Error('the suite is not started')
    return live.suite
  }
  base.beforeAll(async () => {
    const mod = await load()
    let files: Record<string, string> = {}
    if (typeof options.files === 'function') {
      const made = await options.files()
      files = made.files
      remove = made.remove
    } else if (options.files !== undefined) files = { ...options.files }
    const started = await mod.startSuiteServer(files)
    stop = started.stop
    const call = (calls: unknown[]) => mod.jmap(started.base, calls) as Promise<[string, Json, string][]>
    const suite: Suite = {
      base: started.base,
      root: started.root,
      call,
      callAs: async (user, calls) => {
        const res = await fetch(`${started.base}/jmap/api`, {
          method: 'POST',
          headers: { authorization: basic(user), 'content-type': 'application/json' },
          body: JSON.stringify({
            using: [
              'urn:ietf:params:jmap:core',
              'urn:ietf:params:jmap:mail',
              'urn:ietf:params:jmap:submission',
              'urn:ietf:params:jmap:principals',
            ],
            methodCalls: calls,
          }),
        })
        if (!res.ok) throw new Error(`JMAP ${res.status}: ${await res.text()}`)
        return ((await res.json()) as { methodResponses: [string, Json, string][] }).methodResponses
      },
      boxes: async () => {
        const [[, res]] = (await call([
          ['Mailbox/get', { accountId: await account(started.base), properties: ['name', 'role'] }, 'm'],
        ])) as [[string, { list: { id: string; name: string; role: string | null }[] }, string]]
        const out: Record<string, string> = {}
        for (const b of res.list) {
          out[b.name] = b.id
          if (b.role) out[b.role] = b.id
        }
        return out
      },
      mailbox: async (name, parent) => {
        const accountId = await account(started.base)
        const parentId = parent === undefined ? null : ((await suite.boxes())[parent] ?? null)
        const res = (await call([['Mailbox/set', { accountId, create: { n: { name, parentId } } }, 's']]))[0]?.[1] ?? {}
        const id = res.created?.n?.id as string | undefined
        if (id === undefined) throw new Error(`Mailbox/set failed: ${JSON.stringify(res)}`)
        return id
      },
      mail: async (specs) => {
        const accountId = await account(started.base)
        const boxes = await suite.boxes()
        const create: Record<string, unknown> = {}
        for (const [i, s] of specs.entries()) {
          const box = boxes[s.box ?? 'inbox']
          if (box === undefined) throw new Error(`no mailbox ${s.box}`)
          const addr = (a: string) => {
            const m = /^(.*?)\s*<(.+)>$/.exec(a)
            return m ? { name: m[1], email: m[2] } : { name: null, email: a }
          }
          const file = s.attach
          const attach = file
            ? await (async () => {
                const up = (await (
                  await fetch(`${started.base}/jmap/upload/${accountId}/`, {
                    method: 'POST',
                    headers: { authorization: basic(ALICE), 'content-type': file.type },
                    body: file.body,
                  })
                ).json()) as { blobId: string }
                return [{ blobId: up.blobId, type: file.type, name: file.name, disposition: 'attachment' }]
              })()
            : undefined
          create[`m${i}`] = {
            mailboxIds: { [box]: true },
            keywords: { ...(s.seen === false ? {} : { $seen: true }), ...(s.flagged ? { $flagged: true } : {}) },
            from: [addr(s.from ?? 'Bob Builder <bob@suite.test>')],
            to: (s.to ?? [ALICE.username]).map(addr),
            ...(s.cc ? { cc: s.cc.map(addr) } : {}),
            subject: s.subject,
            receivedAt: s.at,
            ...(s.messageId ? { messageId: [s.messageId] } : {}),
            ...(s.inReplyTo ? { inReplyTo: [s.inReplyTo], references: [s.inReplyTo] } : {}),
            ...(s.html
              ? { htmlBody: [{ partId: 'h', type: 'text/html' }], bodyValues: { h: { value: s.html } } }
              : {
                  textBody: [{ partId: 't', type: 'text/plain' }],
                  bodyValues: { t: { value: s.text ?? `Body of ${s.subject}` } },
                }),
            ...(attach ? { attachments: attach } : {}),
          }
        }
        const [name, res] = (await call([['Email/set', { accountId, create }, 's']]))[0] ?? ['', {} as Json]
        if (name !== 'Email/set' || Object.keys(res.notCreated ?? {}).length > 0)
          throw new Error(`seed failed: ${JSON.stringify(res).slice(0, 600)}`)
        const ids: Record<string, string> = {}
        for (const [i, s] of specs.entries()) ids[s.subject] = res.created[`m${i}`].id
        return ids
      },
      accountId: async (user) => {
        const session = (await (
          await fetch(`${started.base}/.well-known/jmap`, { headers: { authorization: basic(user) } })
        ).json()) as { primaryAccounts: Record<string, string> }
        return session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
      },
      admin: async (method, path, body) => {
        const login = await fetch(`${started.base}/auth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(OPERATOR),
        })
        const { access_token } = (await login.json()) as { access_token: string }
        const res = await fetch(`${started.base}/api/v1${path}`, {
          method,
          headers: { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`)
        return res.status === 204 ? {} : ((await res.json()) as Json)
      },
      cookie: async (user) => {
        const res = await fetch(`${started.base}/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: user.username, password: user.password }),
        })
        return (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')
      },
    }
    live.suite = suite
    suiteState.base = started.base
    await options.prepare?.(suite)
  })
  base.afterAll(async () => {
    suiteState.base = ''
    await stop()
    await remove()
    live.suite = undefined
  })
  // `get` is for helpers that run inside tests
  return new Proxy({} as Suite, { get: (_t, key) => (get() as unknown as Record<string | symbol, unknown>)[key] })
}

const basic = (u: { username: string; password: string }) =>
  `Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}`

const accounts = new Map<string, string>()
async function account(base: string): Promise<string> {
  const known = accounts.get(base)
  if (known) return known
  const session = (await (
    await fetch(`${base}/.well-known/jmap`, { headers: { authorization: basic(ALICE) } })
  ).json()) as {
    primaryAccounts: Record<string, string>
  }
  const id = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
  accounts.set(base, id)
  return id
}
