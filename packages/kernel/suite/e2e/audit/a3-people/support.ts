import { expect, type Page } from '@playwright/test'
import { ApiClient } from '../../../src/admin-ui/api.ts'
import { AuthClient } from '../../../src/admin-ui/auth.ts'
import { DirectoryApi, type Principal } from '../../../src/admin-ui/directory.ts'
import { ListsApi } from '../../../src/admin-ui/lists.ts'
import { ServerApi } from '../../../src/admin-ui/server-api.ts'
import { SharingApi } from '../../../src/admin-ui/sharing.ts'
import { TodoApi } from '../../../src/admin-ui/todo.ts'
import { cookieFetch } from '../../../test/admin-ui/support/http.ts'
import { OPERATOR } from '../../../test/admin-ui/support/server.ts'
import { type A3SuiteOptions, startA3Suite } from './server.ts'
import { sendMail } from '../../../test/admin-ui/support/smtp.ts'
import { newUser as newAdminUser, unique, url } from '../../admin-ui/support.ts'

export {
  assertWcagContrast,
  nav,
  OPERATOR,
  publish,
  signIn,
  TENANT,
  TENANT_ADMIN,
  unique,
  url,
  USER,
  withFrozenClock,
} from '../../admin-ui/support.ts'

/**
 * Page errors, console errors (CSP violations among them), failed requests and API answers of 5xx. The answers an
 * action provokes on purpose (4xx the page shows as a message) are not errors; `allow` names more console texts.
 */
export function watchErrors(page: Page, allow: readonly RegExp[] = []): string[] {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    if (/status of (400|401|403|404|405|409|429|503)/.test(m.text())) return
    if (allow.some((a) => a.test(m.text()))) return
    errors.push(`console: ${m.text()}`)
  })
  page.on('requestfailed', (r) => {
    // a navigation away cancels what is in flight
    if (r.failure()?.errorText === 'net::ERR_ABORTED') return
    errors.push(`requestfailed: ${r.method()} ${r.url()} ${r.failure()?.errorText}`)
  })
  page.on('response', (r) => {
    if (r.status() >= 500) errors.push(`${r.status()}: ${r.request().method()} ${r.url()}`)
  })
  return errors
}

/** The directory, lists, to-do and sharing clients of `who` (the operator by default), outside the browser. */
export async function operatorApi(who: { username: string; password: string } = OPERATOR): Promise<{
  directory: DirectoryApi
  lists: ListsApi
  todo: TodoApi
  sharing: SharingApi
  auth: AuthClient
  /** `fetch` with the session cookie, for routes without a client. */
  fetch: ReturnType<typeof cookieFetch>
}> {
  const f = cookieFetch(url())
  const auth = new AuthClient(`${url()}/auth`, f)
  await auth.login(who)
  const api = new ApiClient({ base: `${url()}/api/v1`, csrf: auth.csrf, fetch: f })
  return {
    directory: new DirectoryApi(api),
    lists: new ListsApi(api, new ServerApi(api)),
    todo: new TodoApi(api),
    sharing: new SharingApi(api),
    auth,
    fetch: f,
  }
}

/** A second server, for what the shared one cannot show (an empty directory, a missing service); stopped by `close`. */
export async function freshServer(
  opts: A3SuiteOptions = {},
): Promise<{ url: string; mx: number; close(): Promise<void> }> {
  const suite = await startA3Suite(opts)
  return { url: suite.url, mx: suite.smtp.mx, close: () => suite.close() }
}

export const submissionPort = () => Number(process.env.ADMIN_E2E_SUBMISSION)

/** A person who can post by SMTP submission (and read their mail over JMAP). */
export interface Person extends Principal {
  readonly password: string
}

export async function person(prefix: string): Promise<Person> {
  return newAdminUser(prefix)
}

/** One mail from `from` (a person) over submission. */
export function post(
  from: Person,
  to: readonly string[],
  subject: string,
  body = 'Hello.',
  extra: readonly string[] = [],
): Promise<string> {
  return sendMail({
    port: submissionPort(),
    from: from.name,
    to,
    auth: { username: from.name, password: from.password },
    data: [
      `From: ${from.name}`,
      `To: ${to.join(', ')}`,
      `Subject: ${subject}`,
      `Message-ID: <${unique('m')}@client.test>`,
      ...extra,
      '',
      body,
      '.',
    ].join('\r\n'),
  })
}

export interface Received {
  readonly id: string
  readonly subject: string
  readonly from: string
  readonly seen: boolean
  readonly headers: Readonly<Record<string, string | null>>
  readonly text: string
}

const ADDRESS_HEADERS = new Set(['From', 'Sender', 'To', 'Cc', 'Reply-To'])

type Call = [string, Record<string, unknown>, string]

/** JMAP as `who`, over HTTP Basic (the server's directory accepts it). */
export class Mailbox {
  readonly #auth: string
  constructor(who: { name: string; password: string }) {
    this.#auth = `Basic ${Buffer.from(`${who.name}:${who.password}`).toString('base64')}`
  }

  async call(calls: Call[]): Promise<Call[]> {
    const res = await fetch(`${url()}/jmap/api`, {
      method: 'POST',
      headers: { authorization: this.#auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'],
        methodCalls: calls,
      }),
    })
    if (!res.ok) throw new Error(`JMAP ${res.status}: ${await res.text()}`)
    return ((await res.json()) as { methodResponses: Call[] }).methodResponses
  }

  async session(): Promise<{ accounts: Record<string, { name: string; isPersonal: boolean }>; primary: string }> {
    const res = await fetch(`${url()}/.well-known/jmap`, { headers: { authorization: this.#auth } })
    if (!res.ok) throw new Error(`JMAP session ${res.status}`)
    const s = (await res.json()) as {
      accounts: Record<string, { name: string; isPersonal: boolean }>
      primaryAccounts: Record<string, string>
    }
    return { accounts: s.accounts, primary: s.primaryAccounts['urn:ietf:params:jmap:mail'] as string }
  }

  /** Every message of the account (the signed-in person's own unless `account`), newest first. */
  async messages(account?: string, headers: readonly string[] = []): Promise<Received[]> {
    const accountId = account ?? (await this.session()).primary
    const form = (h: string) => (ADDRESS_HEADERS.has(h) ? 'asAddresses' : 'asText')
    const props = [
      'subject',
      'from',
      'keywords',
      'bodyValues',
      'textBody',
      ...headers.map((h) => `header:${h}:${form(h)}`),
    ]
    const [, query] = (
      await this.call([
        ['Email/query', { accountId, sort: [{ property: 'receivedAt', isAscending: false }], limit: 200 }, 'q'],
      ])
    )[0] as Call
    const ids = (query.ids ?? []) as string[]
    if (ids.length === 0) return []
    const [, got] = (
      await this.call([
        ['Email/get', { accountId, ids, properties: props, fetchTextBodyValues: true, maxBodyValueBytes: 100000 }, 'g'],
      ])
    )[0] as Call
    return ((got.list ?? []) as Record<string, unknown>[]).map((m) => {
      const from = ((m.from ?? []) as { email: string }[])[0]?.email ?? ''
      const values = (m.bodyValues ?? {}) as Record<string, { value: string }>
      const text = Object.values(values)
        .map((v) => v.value)
        .join('\n')
      return {
        id: m.id as string,
        subject: (m.subject ?? '') as string,
        from,
        seen: Boolean((m.keywords as Record<string, boolean> | undefined)?.$seen),
        headers: Object.fromEntries(
          headers.map((h) => {
            const v = m[`header:${h}:${form(h)}`]
            if (v === null || v === undefined) return [h, null]
            return [h, Array.isArray(v) ? v.map((a: { email: string }) => a.email).join(', ') : String(v).trim()]
          }),
        ),
        text,
      }
    })
  }

  /** Sets or clears `$seen` on one message of `account`. */
  async markSeen(account: string, id: string, seen = true): Promise<void> {
    const [, res] = (
      await this.call([
        ['Email/set', { accountId: account, update: { [id]: { 'keywords/$seen': seen || null } } }, 's'],
      ])
    )[0] as Call
    expect(res.notUpdated ?? {}).toEqual({})
  }

  /** The message with `subject` once it has arrived (delivery from the queue is asynchronous). */
  async waitFor(subject: string, account?: string, headers: readonly string[] = []): Promise<Received> {
    let found: Received | undefined
    await expect
      .poll(
        async () => {
          found = (await this.messages(account, headers)).find((m) => m.subject === subject)
          return found !== undefined
        },
        { message: `a message "${subject}" arrives`, timeout: 20_000 },
      )
      .toBe(true)
    return found as Received
  }

  /** The subjects present now (to show that something did NOT arrive, after something else did). */
  async subjects(account?: string): Promise<string[]> {
    return (await this.messages(account)).map((m) => m.subject)
  }
}
