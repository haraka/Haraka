import net from 'node:net'
import { expect, type Page, test as base } from '@playwright/test'
import { ApiClient } from '../../../../src/admin-ui/api.ts'
import { AuthClient } from '../../../../src/admin-ui/auth.ts'
import { DirectoryApi, type Principal } from '../../../../src/admin-ui/directory.ts'
import { cookieFetch } from '../../../../test/admin-ui/support/http.ts'
import { seed } from '../../../../test/admin-ui/support/seed.ts'
import { sendMail } from '../../../../test/admin-ui/support/smtp.ts'
import { directoryServiceRef } from '#auth'
import { type AccountStore, storeServiceRef } from '#store'
import type { AccountId, MailboxId } from 'haraka/core'
import { OPERATOR, type Suite, type SuiteOptions, startSuite } from './server.ts'

export { OPERATOR, sendMail }

export const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`

/** What a page must not do: throw, log an error, fail a request or get a 5xx. A test lists what it provokes on purpose. */
export class PageErrors {
  readonly seen: string[] = []
  // the sign-in page asks for the session before there is one
  // Chromium reports a PUT or DELETE answered 204 (ban, unban, delete a policy) as aborted although it went through
  #allowed: RegExp[] = [
    /^response: 401 GET \/auth\/session$/,
    /^console: .*status of 401/,
    /^requestfailed: (PUT|DELETE) \S*\/api\/v1\/\S+ net::ERR_ABORTED$/,
  ]
  /** Errors matching `pattern` (the text of the console message, failed request or response) are expected. */
  allow(pattern: RegExp): void {
    this.#allowed.push(pattern)
  }
  add(text: string): void {
    if (!this.#allowed.some((p) => p.test(text))) this.seen.push(text)
  }
}

function watch(page: Page, errors: PageErrors): void {
  page.on('pageerror', (e) => errors.add(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.add(`console: ${m.text()}`)
  })
  page.on('requestfailed', (r) => errors.add(`requestfailed: ${r.method()} ${r.url()} ${r.failure()?.errorText}`))
  page.on('response', (r) => {
    if (r.status() >= 400) errors.add(`response: ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`)
  })
}

/** Playwright's `test` with a page-error watch on every page: the test fails when an unexpected error showed up. */
export const test = base.extend<{ errors: PageErrors }>({
  errors: async ({ browserName: _ }, use) => use(new PageErrors()),
  page: async ({ page, errors }, use) => {
    watch(page, errors)
    await use(page)
    expect(errors.seen, 'errors and failed requests on the page').toEqual([])
  },
})

/** `test` plus a server of its own (shaping off, no retention, ...), started for the file and closed after it. */
export function serverTest(
  options: SuiteOptions | (() => Promise<SuiteOptions>),
  /** Runs before the server closes. */
  cleanup?: () => Promise<void>,
): { test: typeof test; suite: () => Suite } {
  let suite: Suite | undefined
  const t = test
  t.beforeAll(async () => {
    const opts = typeof options === 'function' ? await options() : options
    suite = await startSuite({ port: 0, testHooks: true, webmail: true, ...opts })
    await seed(suite.url)
  })
  t.afterAll(async () => {
    await cleanup?.()
    await suite?.close()
    suite = undefined
  })
  return { test: t, suite: () => suite as Suite }
}

export async function signIn(
  page: Page,
  base: string,
  browserName = 'chromium',
  username = OPERATOR.username,
  password = OPERATOR.password,
): Promise<void> {
  if (browserName === 'webkit') await carryCookie(page)
  await page.goto(`${base}/admin/`)
  await page.getByLabel('Username or email').fill(username)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
}

/** WebKit sends no Secure cookie over plain http, which these servers use: the session cookie is carried by hand. */
async function carryCookie(page: Page): Promise<void> {
  let session = ''
  await page.route('**/*', async (route) => {
    if (new URL(route.request().url()).hostname !== '127.0.0.1') return route.fallback()
    const response = await route.fetch({ headers: { ...route.request().headers(), cookie: session } })
    session ||= response.headers()['set-cookie']?.split(';')[0] ?? ''
    return route.fulfill({ response })
  })
}

/** Signs in as the operator and opens a view by its hash route. */
export async function openView(
  page: Page,
  suite: Pick<Suite, 'url'>,
  route: string,
  browserName = 'chromium',
): Promise<void> {
  await signIn(page, suite.url, browserName)
  await page.goto(`${suite.url}/admin/#/${route}`)
}

export async function operatorApiAt(
  base: string,
): Promise<{ directory: DirectoryApi; api: ApiClient; auth: AuthClient }> {
  const f = cookieFetch(base)
  const auth = new AuthClient(`${base}/auth`, f)
  await auth.login(OPERATOR)
  const api = new ApiClient({ base: `${base}/api/v1`, csrf: auth.csrf, fetch: f })
  return { directory: new DirectoryApi(api), api, auth }
}

/** A fresh account in the operator's domain on the server at `base`. */
export async function newAccount(
  base: string,
  prefix: string,
  password = 'user-password-1',
): Promise<Principal & { password: string }> {
  const { directory } = await operatorApiAt(base)
  const name = `${unique(prefix)}@admin.test`
  return { ...(await directory.createPrincipal({ name, emails: [name], password })), password }
}

export type Rcpt = string | { readonly address: string; readonly destination: Record<string, unknown> }

/** A destination of another traffic class than `remote` (`dsn`, `report`, `local`). */
export const toClass = (address: string, cls: string): Rcpt => ({
  address,
  destination: { class: cls, domain: address.slice(address.lastIndexOf('@') + 1), transport: 'smtp', relay: null },
})

export interface EnqueueSpec {
  readonly rcpts: readonly Rcpt[]
  readonly from?: string
  readonly tenant?: string
  readonly campaign?: string
  readonly pool?: string
  readonly quarantine?: string
  readonly leaseMs?: number
  readonly ageMs?: number
}

/** Queues mail through the test hook; answers the queue ids. */
export async function enqueue(
  base: string,
  spec: EnqueueSpec,
): Promise<{ queued: number; ids: string[]; leased: number }> {
  const res = await fetch(`${base}/__test/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(spec),
  })
  expect(res.ok, `enqueue: ${res.status}`).toBe(true)
  return (await res.json()) as { queued: number; ids: string[]; leased: number }
}

/** Mail through the authenticated submission port of the server `suite` (queues it for outbound). */
export async function submit(
  suite: Pick<Suite, 'smtp'>,
  from: { name: string; password: string },
  to: readonly string[],
  extra: { subject?: string } = {},
): Promise<string> {
  return sendMail({
    port: suite.smtp.submission,
    from: from.name,
    to,
    auth: { username: from.name, password: from.password },
    ...extra,
  })
}

const ORIGIN = { protocol: 'admin', session: null } as const

/** Runs `fn` with the open mail store of the account that owns `address` on the server `suite`. */
export async function withStore<T>(
  suite: Pick<Suite, 'server'>,
  address: string,
  fn: (store: AccountStore) => Promise<T>,
): Promise<T> {
  const principal = await suite.server.services.get(directoryServiceRef).lookup(address)
  if (principal === null) throw new Error(`no account ${address}`)
  const service = suite.server.services.get(storeServiceRef)
  await service.ensureAccount(principal.account as AccountId)
  const store = await service.open(principal.account as AccountId)
  try {
    return await fn(store)
  } finally {
    await store.close()
  }
}

const mailboxOf = async (store: AccountStore, name: string): Promise<MailboxId> => {
  const all = await store.mailboxes()
  const found = all.find((m) => m.name === name || m.specialUse.includes(`\\${name}` as never))
  if (!found) throw new Error(`no mailbox ${name} among ${all.map((m) => m.name)}`)
  return found.id
}

/** The raw text of every message in a mailbox (name or special use, e.g. `INBOX`, `Trash`) of the account. */
export function messagesOf(suite: Pick<Suite, 'server'>, address: string, mailbox = 'INBOX'): Promise<string[]> {
  return withStore(suite, address, async (store) => {
    const id = await mailboxOf(store, mailbox)
    const out: string[] = []
    for await (const page of store.fetchMeta(id, { ranges: [[1, 0xffffffff]] }, ['blob', 'size'], {})) {
      for (const m of page) {
        const stream = await store.openPart({ blob: m.blob as never, start: 0, end: m.size as number })
        const chunks: Uint8Array[] = []
        for await (const chunk of stream) chunks.push(chunk)
        out.push(Buffer.concat(chunks).toString())
      }
    }
    return out
  })
}

/** Appends a message to a mailbox of the account. Retention goes by the day it was saved (now), see `skewTime`. */
export function appendMessage(
  suite: Pick<Suite, 'server'>,
  address: string,
  mailbox: string,
  m: { subject: string; internalDate?: number },
): Promise<void> {
  return withStore(suite, address, async (store) => {
    const w = store.blobWriter()
    await w.write(Buffer.from(`From: old@example.org\r\nTo: ${address}\r\nSubject: ${m.subject}\r\n\r\nbody\r\n`))
    await store.append(
      await mailboxOf(store, mailbox),
      [{ blob: await w.commit(), flags: [], internalDate: m.internalDate ?? Date.now() }],
      ORIGIN,
    )
  })
}

export const DAY = 86_400_000

/** A smarthost that accepts the connection and never speaks: the mail sent to it stays under delivery. */
export async function startStallServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((s) => {
    sockets.add(s)
    s.on('error', () => undefined)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as net.AddressInfo).port,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

export interface Smarthost {
  readonly port: number
  /** Messages accepted so far, as `rcpt` lists. */
  readonly accepted: string[][]
  close(): Promise<void>
}

/**
 * A smarthost the outbound relay talks to. It accepts every message; a recipient whose local part starts `slow-`
 * is answered `421 4.7.28` (a provider's throttling reply), `bad-` `550 5.1.1`.
 */
export async function startSmarthost(): Promise<Smarthost> {
  const sockets = new Set<net.Socket>()
  const accepted: string[][] = []
  const server = net.createServer((s) => {
    sockets.add(s)
    s.on('error', () => undefined)
    s.on('close', () => sockets.delete(s))
    s.setEncoding('utf8')
    let rcpts: string[] = []
    let data = false
    let buf = ''
    s.write('220 smarthost.test ESMTP\r\n')
    s.on('data', (chunk: string) => {
      buf += chunk
      for (;;) {
        if (data) {
          const end = buf.indexOf('\r\n.\r\n')
          if (end < 0) return
          buf = buf.slice(end + 5)
          data = false
          accepted.push(rcpts)
          s.write('250 2.0.0 queued\r\n')
          continue
        }
        const eol = buf.indexOf('\r\n')
        if (eol < 0) return
        const line = buf.slice(0, eol)
        buf = buf.slice(eol + 2)
        const verb = line.slice(0, 4).toUpperCase()
        if (verb === 'EHLO' || verb === 'HELO') s.write('250-smarthost.test\r\n250 8BITMIME\r\n')
        else if (verb === 'MAIL') {
          rcpts = []
          s.write('250 2.1.0 ok\r\n')
        } else if (verb === 'RCPT') {
          const to = /<([^>]*)>/.exec(line)?.[1] ?? ''
          if (to.startsWith('slow-')) s.write('421 4.7.28 slow down, too many messages\r\n')
          else if (to.startsWith('bad-')) s.write('550 5.1.1 no such user\r\n')
          else {
            rcpts.push(to)
            s.write('250 2.1.5 ok\r\n')
          }
        } else if (verb === 'DATA') {
          if (rcpts.length === 0) s.write('554 5.5.1 no valid recipients\r\n')
          else {
            data = true
            s.write('354 go ahead\r\n')
          }
        } else if (verb === 'RSET') s.write('250 ok\r\n')
        else if (verb === 'QUIT') {
          s.write('221 bye\r\n')
          s.end()
        } else s.write('250 ok\r\n')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as net.AddressInfo).port,
    accepted,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

/**
 * A server whose outbound mail all goes to a `Smarthost` and whose shaping rules have four sources: `ip1` (plain),
 * `ip2` (warming up for ten years), `ip3` (own address and EHLO name, one message a day) and `ip4` (disabled); pools
 * `bulk` (ip1 ×1, ip2 ×3), `warm` (ip3) and `solo` (ip1); and one rule: a `421 4.7.28` reply throttles the path.
 */
export function shapedServer(): { test: typeof test; suite: () => Suite; smarthost: () => Smarthost } {
  let smarthost: Smarthost
  const today = new Date().toISOString().slice(0, 10)
  const { test: t, suite } = serverTest(
    async () => {
      smarthost = await startSmarthost()
      return {
        config: {
          outbound: { relay: { host: '127.0.0.1', port: smarthost.port } },
          shaping: {
            sources: {
              ip1: {},
              ip2: {
                warmup: {
                  start: '2026-01-01',
                  schedule: [
                    { day: 1, per_hour: 10000, per_day: 100000 },
                    { day: 3650, per_day: 200000 },
                  ],
                },
              },
              ip3: {
                address: '127.0.0.1',
                ehlo: 'mx3.audit.test',
                warmup: {
                  start: today,
                  schedule: [
                    { day: 1, per_day: 1 },
                    { day: 30, per_day: 5 },
                  ],
                },
              },
              ip4: { enabled: false },
            },
            pools: { bulk: ['ip1', { source: 'ip2', weight: 3 }], warm: ['ip3'], solo: ['ip1'] },
            default: {
              automation: [
                {
                  match: '^421 4\\.7\\.28 ',
                  threshold: 1,
                  window: '10m',
                  action: 'throttle',
                  max_connections: 1,
                  duration: '1h',
                },
              ],
            },
          },
        },
      }
    },
    () => smarthost.close(),
  )
  return { test: t, suite, smarthost: () => smarthost }
}

const realNow = Date.now.bind(Date)
let skew = 0
/**
 * Retention reads `Date.now` when the server starts, with no clock service to replace: this module makes `Date.now` run
 * ahead of the real time by `skewTime(ms)`, so messages saved today are old to a run made `ms` later. Servers started
 * after this module loads see it. Set it back to 0 when done; a session made at one skew is not valid at another.
 */
export const skewTime = (ms: number): void => {
  skew = ms
}
Date.now = () => realNow() + skew
