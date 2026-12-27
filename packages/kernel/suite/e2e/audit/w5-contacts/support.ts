import { type APIRequestContext, expect, type Page, test as base } from '@playwright/test'

export interface User {
  readonly username: string
  readonly password: string
}

export const ALICE: User = { username: 'alice@suite.test', password: 'alice-dev-password' }
export const BOB: User = { username: 'bob@suite.test', password: 'bob-dev-password' }
const OPERATOR: User = { username: 'admin@suite.test', password: 'admin-dev-password' }

export const serverUrl = (): string => process.env.WEBMAIL_SUITE_URL as string

// biome-ignore lint/suspicious/noExplicitAny: JMAP and admin API answers, read loosely by the tests
export type Json = Record<string, any>

const basic = (u: User) => `Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}`

/** The operator's admin API (`/api/v1`), the way the suite's other specs reach it. */
export async function admin(method: string, path: string, body?: unknown): Promise<Json> {
  const login = await fetch(`${serverUrl()}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(OPERATOR),
  })
  const { access_token } = (await login.json()) as Json
  const res = await fetch(`${serverUrl()}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`)
  return res.status === 204 ? {} : ((await res.json()) as Json)
}

let seq = 0
/** A name that is unique in this run and in every later run of the same server. */
export const unique = (label: string): string => `${label}${Date.now().toString(36)}${++seq}`

/** A fresh account, so a test starts with no contacts, no shares and no notices of other tests. */
export async function newUser(label: string): Promise<User> {
  const username = `${unique(label)}@suite.test`
  const password = 'plain-user-password-1'
  await admin('POST', '/directory/principals', { name: username, emails: [username], password })
  return { username, password }
}

const USING = [
  'urn:ietf:params:jmap:core',
  'urn:ietf:params:jmap:mail',
  'urn:ietf:params:jmap:contacts',
  'urn:ietf:params:jmap:calendars',
  'urn:ietf:params:jmap:principals',
  'urn:ietf:params:jmap:filenode',
]

/** JMAP as a user (HTTP Basic), for seeding and for what a test changes "elsewhere". */
export class Jmap {
  readonly user: User
  readonly accounts: Record<string, string>

  private constructor(user: User, accounts: Record<string, string>) {
    this.user = user
    this.accounts = accounts
  }

  static async as(user: User): Promise<Jmap> {
    const res = await fetch(`${serverUrl()}/.well-known/jmap`, { headers: { authorization: basic(user) } })
    if (!res.ok) throw new Error(`session for ${user.username}: ${res.status}`)
    const s = (await res.json()) as Json
    return new Jmap(user, s.primaryAccounts)
  }

  get contacts(): string {
    return this.accounts['urn:ietf:params:jmap:contacts'] as string
  }
  get mail(): string {
    return this.accounts['urn:ietf:params:jmap:mail'] as string
  }
  get calendars(): string {
    return this.accounts['urn:ietf:params:jmap:calendars'] as string
  }

  async raw(method: string, args: Json): Promise<[string, Json]> {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`${serverUrl()}/jmap/api`, {
        method: 'POST',
        headers: { authorization: basic(this.user), 'content-type': 'application/json' },
        body: JSON.stringify({ using: USING, methodCalls: [[method, args, 'a']] }),
      })
      const answer = (await res.json()) as { methodResponses?: [string, Json, string][]; limit?: string }
      // the pages a test has open use the user's concurrent requests too: ask again
      if (answer.limit === 'maxConcurrentRequests' && attempt < 5) {
        await new Promise((resolve) => setTimeout(resolve, 150 * attempt))
        continue
      }
      if (answer.methodResponses === undefined) throw new Error(`${method}: ${JSON.stringify(answer)}`)
      const [name, body] = answer.methodResponses[0] as [string, Json, string]
      return [name, body]
    }
  }

  async call<T = Json>(method: string, args: Json): Promise<T> {
    const [name, body] = await this.raw(method, args)
    if (name === 'error') throw new Error(`${method}: ${JSON.stringify(body)}`)
    return body as T
  }

  /** A `/set` that must succeed: returns the created ids by creation key. */
  async set(method: string, args: Json): Promise<Record<string, string>> {
    const res = await this.call<Json>(method, args)
    const failed = { ...res.notCreated, ...res.notUpdated, ...res.notDestroyed }
    if (Object.keys(failed).length) throw new Error(`${method}: ${JSON.stringify(failed)}`)
    return Object.fromEntries(Object.entries<Json>(res.created ?? {}).map(([k, v]) => [k, v.id]))
  }

  async books(accountId = this.contacts): Promise<Json[]> {
    return (await this.call('AddressBook/get', { accountId, ids: null })).list
  }

  async defaultBook(accountId = this.contacts): Promise<string> {
    const books = await this.books(accountId)
    return (books.find((b) => b.isDefault) ?? books[0])?.id as string
  }

  async createBook(name: string, extra: Json = {}): Promise<string> {
    return (await this.set('AddressBook/set', { accountId: this.contacts, create: { b: { name, ...extra } } }))
      .b as string
  }

  /** A contact card in the default book (or `book`), made without the editor. */
  async createCard(card: Json, book?: string, accountId = this.contacts): Promise<string> {
    const bookId = book ?? (await this.defaultBook(accountId))
    return (
      await this.set('ContactCard/set', {
        accountId,
        create: {
          c: { '@type': 'Card', version: '2.0', kind: 'individual', addressBookIds: { [bookId]: true }, ...card },
        },
      })
    ).c as string
  }

  async getCard(id: string, accountId = this.contacts): Promise<Json> {
    return (await this.call('ContactCard/get', { accountId, ids: [id] })).list[0]
  }

  async cards(accountId = this.contacts): Promise<Json[]> {
    const q = await this.call('ContactCard/query', { accountId })
    const list = (await this.call('ContactCard/get', { accountId, ids: q.ids })).list as Json[]
    // the company Directory is a read-only book every account sees
    return list.filter((c) => !c.addressBookIds.directory)
  }

  async destroyCard(id: string, accountId = this.contacts): Promise<void> {
    await this.set('ContactCard/set', { accountId, destroy: [id] })
  }

  /** Gives `principalId` the rights (`null` takes them away) on an object of this user's account: `method` is e.g. `AddressBook/set`. */
  async share(
    method: string,
    objectId: string,
    principalId: string,
    rights: Json | null,
    accountId?: string,
  ): Promise<void> {
    const acc =
      accountId ??
      (method.startsWith('AddressBook') ? this.contacts : method.startsWith('Calendar') ? this.calendars : this.mail)
    await this.set(method, { accountId: acc, update: { [objectId]: { [`shareWith/${principalId}`]: rights } } })
  }

  /** Shows an object of another account in this user's lists (`isSubscribed`, in the owner's account). */
  async subscribe(method: string, ownerAccountId: string, objectId: string, on = true): Promise<void> {
    await this.set(method, { accountId: ownerAccountId, update: { [objectId]: { isSubscribed: on } } })
  }

  /** A message straight into the inbox; `from` false makes it a message the user wrote to `who`. */
  async putMail(subject: string, who: { name: string; email: string }, from: boolean): Promise<void> {
    const boxes = (await this.call('Mailbox/get', { accountId: this.mail, ids: null })).list as Json[]
    const inbox = boxes.find((m) => m.role === 'inbox')?.id as string
    const me = { email: this.user.username }
    await this.set('Email/set', {
      accountId: this.mail,
      create: {
        e: {
          mailboxIds: { [inbox]: true },
          keywords: { $seen: true },
          from: from ? [who] : [me],
          to: from ? [me] : [who],
          subject,
          textBody: [{ partId: 't', type: 'text/plain' }],
          bodyValues: { t: { value: `${subject} body` } },
        },
      },
    })
  }

  /** The principal id others share with (RFC 9670), found by text. */
  async principal(text: string): Promise<string> {
    const q = await this.call('Principal/query', { accountId: this.mail, filter: { text } })
    const id = q.ids[0] as string | undefined
    if (id === undefined) throw new Error(`no principal for ${text}`)
    return id
  }
}

/** Everything the page reported that no test expects: console errors, page errors, failed requests, 5xx answers. */
export interface Noise {
  readonly seen: string[]
  /** Errors a test provokes on purpose (a route it made fail). */
  allow(pattern: RegExp): void
}

export const test = base.extend<{ noise: Noise; signIn: (user: User, hash?: string) => Promise<void> }>({
  noise: [
    async ({ page }, use) => {
      const seen: string[] = []
      const allowed: RegExp[] = []
      const note = (text: string) => seen.push(text)
      page.on('pageerror', (e) => note(`pageerror: ${e.message}`))
      page.on('console', (m) => {
        // the session probe before sign-in is an expected 401
        if (m.type() === 'error' && !/\b401\b/.test(m.text())) note(`console: ${m.text()}`)
      })
      page.on('requestfailed', (r) => {
        const why = r.failure()?.errorText ?? ''
        // a navigation or a closed page cancels what is in flight; the push stream ends with the page
        if (/ERR_ABORTED|cancelled|NS_BINDING_ABORTED/i.test(why) || r.url().includes('/eventsource')) return
        note(`requestfailed: ${r.method()} ${r.url()} ${why}`)
      })
      page.on('response', (r) => {
        if (r.status() >= 500) note(`response ${r.status()}: ${r.request().method()} ${r.url()}`)
      })
      await use({ seen, allow: (p) => allowed.push(p) })
      const unexpected = seen.filter((s) => !allowed.some((p) => p.test(s)))
      expect(unexpected, 'errors the page reported').toEqual([])
    },
    { auto: true },
  ],
  signIn: async ({ page, browserName }, use) => {
    await use((user, hash = '') => signInTo(page, browserName, user, hash))
  },
})

export { expect }

export const BOOK_READ = { mayRead: true }
export const BOOK_WRITE = { mayRead: true, mayWrite: true }
export const BOOK_MANAGE = { mayRead: true, mayWrite: true, mayShare: true, mayDelete: true }

export const cardRows = (page: Page) => page.locator('.card-row')
export const rowOf = (page: Page, name: string | RegExp) => page.locator('.card-row').filter({ hasText: name })

/** Waits until the contacts list has loaded. */
export async function contactsReady(page: Page): Promise<void> {
  await expect(page.locator('.contacts-list[data-status=ready]')).toBeVisible()
}

export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/** Types into the app's own question dialog and presses its button. */
export async function answerText(page: Page, text: string, button: string): Promise<void> {
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox').fill(text)
  await dialog.getByRole('button', { name: button, exact: true }).click()
}

/** Presses a button of the app's own confirm dialog. */
export async function answerConfirm(page: Page, button: string): Promise<void> {
  await page.getByRole('dialog').getByRole('button', { name: button, exact: true }).click()
}

export type { APIRequestContext }

/**
 * The session the server sends, minus some capabilities: what a server without Contacts, Calendars or Delegation
 * looks like to the page. The page must be opened (or reloaded) after this.
 */
export async function withoutCapabilities(page: Page, urns: readonly string[]): Promise<void> {
  await page.route(/\/(\.well-known\/jmap|jmap\/session)$/, async (route) => {
    const response = await route.fetch()
    const session = (await response.json()) as Json
    for (const urn of urns) {
      delete session.capabilities?.[urn]
      for (const account of Object.values<Json>(session.accounts ?? {})) delete account.accountCapabilities?.[urn]
      delete session.primaryAccounts?.[urn]
    }
    await route.fulfill({ response, json: session })
  })
}

/** Makes every JMAP request that includes `method` answer with an error for each of its calls, without reaching the server. */
export async function failJmap(page: Page, method: string, type = 'serverFail'): Promise<void> {
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postDataJSON() as { methodCalls: [string, Json, string][] }
    if (!body.methodCalls.some(([m]) => m === method)) return route.fallback()
    await route.fulfill({
      json: {
        methodResponses: body.methodCalls.map(([, , id]) => [
          'error',
          { type, description: 'made to fail by the test' },
          id,
        ]),
      },
    })
  })
}

const EVIDENCE = '/Users/matt/Dev/research/haraka-e2e-audit-2026/evidence/w5-contacts'

/** Runs the assertion a known bug breaks; with `W5_EVIDENCE=1` the failing screen is saved as `<bug>.png`. */
export async function bugShot(page: Page, bug: string, assertion: () => Promise<unknown>): Promise<void> {
  try {
    await assertion()
  } catch (err) {
    if (process.env.W5_EVIDENCE) await page.screenshot({ path: `${EVIDENCE}/${bug}.png` })
    throw err
  }
}

/**
 * Signs in to the suite server. A copy of `suiteLogin` (e2e/webmail/phone.ts) whose WebKit cookie route ignores a
 * request the page has cancelled (a navigation, the end of the test): the original then fails the test with "Fetch
 * response has been disposed". WebKit sends no Secure cookie over plain http, so the session cookie is carried by
 * hand there; the push stream is left out because a fetched response arrives whole.
 */
async function signInTo(page: Page, browserName: string, user: User, hash: string): Promise<void> {
  if (browserName === 'webkit') {
    let session = ''
    await page.route('**/*', async (route) => {
      if (new URL(route.request().url()).hostname !== '127.0.0.1') return route.fallback()
      if (route.request().url().includes('/eventsource')) return route.abort()
      try {
        const response = await route.fetch({ headers: { ...route.request().headers(), cookie: session } })
        session ||= response.headers()['set-cookie']?.split(';')[0] ?? ''
        await route.fulfill({ response })
      } catch {
        // the page cancelled the request while it was in flight
      }
    })
  }
  const language = hash.startsWith('?')
  await page.goto(`/webmail/${language ? '' : hash}`)
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  if (language) {
    await page.goto(`/webmail/${hash}`)
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  }
}
