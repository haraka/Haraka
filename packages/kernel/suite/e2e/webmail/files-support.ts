import { expect, type Page, test } from '@playwright/test'
import { suiteLogin } from './phone.ts'

export interface User {
  readonly username: string
  readonly password: string
}

/** The suite server (the real one) or, while it is unavailable, the fake the other specs use. */
export const baseUrl = (): string => (process.env.WEBMAIL_SUITE_URL ?? process.env.WEBMAIL_E2E_URL) as string

const suite = process.env.WEBMAIL_SUITE_URL !== undefined
export const ALICE: User = suite
  ? { username: 'alice@suite.test', password: 'alice-dev-password' }
  : { username: 'alice@example.com', password: 'alice-password' }
export const BOB: User = suite
  ? { username: 'bob@suite.test', password: 'bob-dev-password' }
  : { username: 'bob@example.net', password: 'bob-password' }

const OPERATOR: User = { username: 'admin@suite.test', password: 'admin-dev-password' }

const USING = [
  'urn:ietf:params:jmap:core',
  'urn:ietf:params:jmap:filenode',
  'urn:ietf:params:jmap:quota',
  'urn:ietf:params:jmap:principals',
]

type Obj = Record<string, unknown>

const signedIn = new Map<string, Promise<Api>>()

/** JMAP as a user, with the sign-in cookie of the webmail: for seeding and for what a test changes "elsewhere". */
export class Api {
  readonly accountId: string
  readonly #cookie: string
  readonly #csrf: string
  readonly #base: string

  private constructor(base: string, cookie: string, csrf: string, accountId: string) {
    this.#base = base
    this.#cookie = cookie
    this.#csrf = csrf
    this.accountId = accountId
  }

  /** One sign-in per user for the run: the server throttles sign-ins, and a session outlasts a test. */
  static as(user: User): Promise<Api> {
    let api = signedIn.get(user.username)
    if (api === undefined) {
      api = Api.#signIn(user)
      signedIn.set(user.username, api)
    }
    return api
  }

  static async #signIn(user: User): Promise<Api> {
    const base = baseUrl()
    const res = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(user),
    })
    if (!res.ok) throw new Error(`sign-in as ${user.username}: ${res.status}`)
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ')
    const { csrfToken } = (await res.json()) as { csrfToken: string }
    const session = await fetch(`${base}/.well-known/jmap`, { headers: { cookie } })
    const { primaryAccounts } = (await session.json()) as { primaryAccounts: Record<string, string> }
    return new Api(base, cookie, csrfToken, primaryAccounts['urn:ietf:params:jmap:filenode'] as string)
  }

  async call<T = Obj>(method: string, args: Obj, accountId = this.accountId): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`${this.#base}/jmap/api`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: this.#cookie, 'x-csrf-token': this.#csrf },
        body: JSON.stringify({ using: USING, methodCalls: [[method, { accountId, ...args }, 'a']] }),
      })
      const answer = (await res.json()) as { methodResponses?: [string, Obj, string][]; limit?: string }
      // the pages a test has open use the user's concurrent requests too: ask again
      if (answer.limit === 'maxConcurrentRequests' && attempt < 5) {
        await new Promise((resolve) => setTimeout(resolve, 150 * attempt))
        continue
      }
      if (answer.methodResponses === undefined) throw new Error(`${method}: ${JSON.stringify(answer)}`)
      const [name, body] = answer.methodResponses[0] as [string, Obj, string]
      if (name === 'error') throw new Error(`${method}: ${JSON.stringify(body)}`)
      return body as T
    }
  }

  async upload(data: string | Uint8Array, type = 'application/octet-stream'): Promise<string> {
    const res = await fetch(`${this.#base}/jmap/upload/${this.accountId}/`, {
      method: 'POST',
      headers: { 'content-type': type, cookie: this.#cookie, 'x-csrf-token': this.#csrf },
      body: data as BodyInit,
    })
    return ((await res.json()) as { blobId: string }).blobId
  }

  async mkdir(parentId: string | null, name: string): Promise<string> {
    const res = await this.call<{ created?: Record<string, { id: string }>; notCreated?: Obj }>('FileNode/set', {
      create: { d: { '@type': 'Directory', parentId, name } },
    })
    const id = res.created?.d?.id
    if (id === undefined) throw new Error(`mkdir ${name}: ${JSON.stringify(res.notCreated)}`)
    return id
  }

  async put(
    parentId: string | null,
    name: string,
    data: string | Uint8Array,
    type = 'application/octet-stream',
  ): Promise<string> {
    const blobId = await this.upload(data, type)
    const res = await this.call<{ created?: Record<string, { id: string }>; notCreated?: Obj }>('FileNode/set', {
      create: { f: { '@type': 'File', parentId, name, blobId, mediaType: type } },
    })
    const id = res.created?.f?.id
    if (id === undefined) throw new Error(`put ${name}: ${JSON.stringify(res.notCreated)}`)
    return id
  }

  /** The principal id others share with (RFC 9670): found by text. */
  async principalId(text: string): Promise<string> {
    const q = await this.call<{ ids: string[] }>('Principal/query', { filter: { text } })
    const id = q.ids[0]
    if (id === undefined) throw new Error(`no principal for ${text}`)
    return id
  }

  async share(folderId: string, principalId: string, rights: Obj | null): Promise<void> {
    const res = await this.call<{ notUpdated?: Obj }>('FileNode/set', {
      update: { [folderId]: { [`shareWith/${principalId}`]: rights } },
    })
    if (res.notUpdated) throw new Error(`share: ${JSON.stringify(res.notUpdated)}`)
  }

  /** Shows the shared folder in this user's lists (isSubscribed, in the owner's account). */
  async subscribe(ownerAccountId: string, folderId: string): Promise<void> {
    await this.call('FileNode/set', { update: { [folderId]: { isSubscribed: true } } }, ownerAccountId)
  }

  async rename(id: string, name: string): Promise<void> {
    await this.call('FileNode/set', { update: { [id]: { name } } })
  }

  async children(parentId: string | null): Promise<{ id: string; name: string; '@type': string }[]> {
    const q = await this.call<{ ids: string[] }>('FileNode/query', {
      filter: parentId === null ? { isTopLevel: true } : { parentId },
    })
    const got = await this.call<{ list: { id: string; name: string; '@type': string }[] }>('FileNode/get', {
      ids: q.ids,
      properties: ['name'],
    })
    return got.list
  }

  async find(parentId: string | null, name: string): Promise<string | undefined> {
    return (await this.children(parentId)).find((n) => n.name === name)?.id
  }

  /** `bytes(n)` of deterministic content, so a download can be compared. */
  static bytes(n: number, seed = 1): Uint8Array {
    const out = new Uint8Array(n)
    let x = seed
    for (let i = 0; i < n; i++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff
      out[i] = x & 0xff
    }
    return out
  }
}

/**
 * A user whose storage is 2 MiB, for the near-full screens: made through the admin API on the suite, a fixed user of
 * the fake otherwise.
 */
export async function smallUser(): Promise<User> {
  if (!suite) return { username: 'dave@example.net', password: 'dave-password' }
  const login = await fetch(`${baseUrl()}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(OPERATOR),
  })
  const { csrfToken } = (await login.json()) as { csrfToken: string }
  // the session cookie is Secure, which a plain fetch to http://127.0.0.1 would not send back
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string
  const username = `small${Date.now().toString(36)}@suite.test`
  const password = 'plain-user-password-1'
  const res = await fetch(`${baseUrl()}/api/v1/directory/principals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrfToken },
    body: JSON.stringify({
      name: username,
      emails: [username],
      password,
      quota: { storage: 2 * 1024 * 1024, messages: null, mailboxes: null },
    }),
  })
  if (res.status !== 201) throw new Error(`creating ${username}: ${res.status} ${await res.text()}`)
  return { username, password }
}

let seq = 0

/** A folder of its own for one test, so tests do not see each other's files. */
export async function sandbox(api: Api, label: string): Promise<{ id: string; hash: string; name: string }> {
  const name = `${label} ${Date.now().toString(36)}${++seq}`
  const id = await api.mkdir(null, name)
  return { id, name, hash: `#/files/folder/${id}` }
}

export async function openFiles(page: Page, browserName: string, hash = '#/files', user: User = ALICE): Promise<void> {
  await suiteLogin(page, browserName, user, hash)
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
}

export const rowsOf = (page: Page) => page.locator('.files-row:not(.placeholder):not(.new-folder-row)')
export const rowNamed = (page: Page, name: string) =>
  page.locator(`.files-row[aria-label^="${name.replace(/"/g, '\\"')},"]`)

export const READ = { mayRead: true }
export const EDIT = { mayRead: true, mayAddChildren: true, mayRename: true, mayDelete: true, mayModifyContent: true }
export const MANAGE = { ...EDIT, mayShare: true }

/** With `FILES_SHOTS=<dir>` set, writes a screenshot of the page there (the design review). */
export async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.FILES_SHOTS
  if (dir === undefined) return
  await page.screenshot({ path: `${dir}/${test.info().project.name}-${name}.png`, scale: 'css' })
}
