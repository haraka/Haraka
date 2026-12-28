import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type Browser, type CDPSession, expect, type Page, test as base } from '@playwright/test'

export type Who = { username: string; password: string }
export const ALICE: Who = { username: 'alice@suite.test', password: 'alice-dev-password' }
export const BOB: Who = { username: 'bob@suite.test', password: 'bob-dev-password' }
const OPERATOR: Who = { username: 'admin@suite.test', password: 'admin-dev-password' }
// biome-ignore lint/suspicious/noExplicitAny: JMAP and admin API answers, read loosely by the tests
export type Json = Record<string, any>

export const suiteUrl = () => process.env.WEBMAIL_SUITE_URL as string
const basic = (w: Who) => `Basic ${Buffer.from(`${w.username}:${w.password}`).toString('base64')}`

/**
 * `test` with a check on every page of a test: no page error, no console error and no failed request except the
 * ones named in `expectedErrors` (regular expressions on the message). A request cut off by a navigation is not a failure.
 */
export const test = base.extend<{ expectedErrors: RegExp[]; watch: void }>({
  expectedErrors: [[], { option: true }],
  watch: [
    async ({ context, expectedErrors }, use) => {
      const errors: string[] = []
      const watch = (page: Page): void => {
        page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
        page.on('console', (m) => {
          if (m.type() === 'error') errors.push(`console: ${m.text()}`)
        })
        page.on('requestfailed', (r) => {
          const why = r.failure()?.errorText ?? ''
          if (!/ERR_ABORTED|cancelled|aborted/i.test(why)) errors.push(`requestfailed: ${r.method()} ${r.url()} ${why}`)
        })
      }
      for (const p of context.pages()) watch(p)
      context.on('page', watch)
      await use()
      // the session probe before sign-in is an expected 401
      const unexpected = errors.filter((e) => !/status of 401/.test(e) && !expectedErrors.some((x) => x.test(e)))
      expect(unexpected, 'console errors, page errors and failed requests').toEqual([])
    },
    { auto: true },
  ],
})
export { expect }

/** JMAP calls as a user, for set-up and checks outside the browser. */
export async function jmap(who: Who, calls: unknown[], using: string[] = []): Promise<Json[]> {
  const res = await fetch(`${suiteUrl()}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basic(who), 'content-type': 'application/json' },
    body: JSON.stringify({
      using: [
        'urn:ietf:params:jmap:core',
        'urn:ietf:params:jmap:mail',
        'urn:ietf:params:jmap:principals',
        'urn:ietf:params:jmap:calendars',
        ...using,
      ],
      methodCalls: calls,
    }),
  })
  expect(res.ok, `JMAP ${res.status}`).toBe(true)
  return ((await res.json()) as { methodResponses: Json[] }).methodResponses.map((r) => r[1])
}

export async function accountOf(who: Who): Promise<string> {
  const s = (await (
    await fetch(`${suiteUrl()}/.well-known/jmap`, { headers: { authorization: basic(who) } })
  ).json()) as Json
  return s.primaryAccounts['urn:ietf:params:jmap:mail']
}

/** The operator's admin API. */
export async function admin(method: string, path: string, body?: unknown): Promise<Json> {
  const login = await fetch(`${suiteUrl()}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(OPERATOR),
  })
  const { access_token } = (await login.json()) as Json
  const res = await fetch(`${suiteUrl()}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  expect(res.ok, `${method} ${path}: ${res.status}`).toBe(true)
  return res.status === 204 ? {} : ((await res.json()) as Json)
}

/** A new account with its own name, so a test owns its mailbox, push subscriptions and delegations. */
export async function newUser(prefix: string): Promise<Who> {
  const username = `${prefix}${Date.now().toString(36)}${randomBytes(3).toString('hex')}@suite.test`
  const password = 'plain-user-password-1'
  await admin('POST', '/directory/principals', { name: username, emails: [username], password })
  return { username, password }
}

export async function inboxId(who: Who): Promise<string> {
  const [boxes] = await jmap(who, [['Mailbox/get', { accountId: await accountOf(who), ids: null }, 'm']])
  return boxes?.list.find((m: Json) => m.role === 'inbox').id
}

export interface MailOptions {
  read?: boolean
  from?: { name: string; email: string }
  text?: string
  receivedAt?: string
  mailboxId?: string
  account?: string
}

/** A message straight into a mailbox (the Inbox by default) of `who`; returns its id. */
export async function putMail(who: Who, subject: string, o: MailOptions = {}): Promise<string> {
  const account = o.account ?? (await accountOf(who))
  const [r] = await jmap(who, [
    [
      'Email/set',
      {
        accountId: account,
        create: {
          e: {
            mailboxIds: { [o.mailboxId ?? (await inboxId(who))]: true },
            keywords: o.read ? { $seen: true } : {},
            from: [o.from ?? { name: 'Dana Scully', email: 'dana@example.org' }],
            to: [{ email: who.username }],
            subject,
            ...(o.receivedAt ? { receivedAt: o.receivedAt } : {}),
            textBody: [{ partId: 't', type: 'text/plain' }],
            bodyValues: { t: { value: o.text ?? `${subject} body` } },
          },
        },
      },
      'e',
    ],
  ])
  expect(r?.created?.e, JSON.stringify(r)).toBeTruthy()
  return r?.created.e.id
}

export async function signIn(page: Page, who: Who, hash = ''): Promise<void> {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  if (hash) await page.goto(`/webmail/${hash}`)
}

/** A second browser context signed in as `who`. */
export async function as(browser: Browser, who: Who, baseURL: string | undefined): Promise<Page> {
  const page = await (await browser.newContext({ baseURL })).newPage()
  await signIn(page, who)
  return page
}

export const openTab = async (page: Page, tab: string): Promise<void> => {
  await page.goto(`/webmail/#/settings/${tab}`)
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

/** The account id mail is in, as the session names it. */
export const pageAccount = (page: Page): Promise<string> =>
  page.evaluate(
    async () =>
      ((await (await fetch('/.well-known/jmap')).json()) as { primaryAccounts: Record<string, string> })
        .primaryAccounts['urn:ietf:params:jmap:mail'] as string,
  )

// ---- Web Push -------------------------------------------------------------------------------------------------

const b64u = (b: Buffer): string => b.toString('base64url')

/** What a browser's push subscription holds: the endpoint, and the key pair only the browser knows. */
export interface StubKeys {
  readonly endpoint: string
  readonly p256dh: string
  readonly auth: string
  readonly privateKey: Buffer
  readonly publicKey: Buffer
  readonly authSecret: Buffer
}

/** A loopback push service: it keeps the encrypted messages the server POSTs to each endpoint. */
export class PushService {
  readonly #received: Map<string, Buffer[]>
  readonly #server: Server
  readonly url: string
  private constructor(server: Server, url: string, received: Map<string, Buffer[]>) {
    this.#server = server
    this.url = url
    this.#received = received
  }
  static async start(): Promise<PushService> {
    const received = new Map<string, Buffer[]>()
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const path = req.url ?? ''
        received.set(path, [...(received.get(path) ?? []), Buffer.concat(chunks)])
        res.writeHead(201).end()
      })
    })
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
    return new PushService(server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received)
  }
  /** A subscription whose endpoint is `name` on this service, with a fresh key pair. */
  subscription(name: string): StubKeys {
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    const authSecret = randomBytes(16)
    return {
      endpoint: `${this.url}/${name}`,
      p256dh: b64u(ecdh.getPublicKey()),
      auth: b64u(authSecret),
      privateKey: ecdh.getPrivateKey(),
      publicKey: ecdh.getPublicKey(),
      authSecret,
    }
  }
  /** The decrypted JSON messages the server pushed to `keys.endpoint`. */
  messages(keys: StubKeys): Json[] {
    return (this.#received.get(new URL(keys.endpoint).pathname) ?? []).map((b) => JSON.parse(decryptWebPush(b, keys)))
  }
  close(): Promise<void> {
    return new Promise((ok) => this.#server.close(() => ok()))
  }
}

/** RFC 8291 + RFC 8188 aes128gcm: the plaintext of a push message for the subscription `keys`. */
export function decryptWebPush(body: Buffer, keys: StubKeys): string {
  const salt = body.subarray(0, 16)
  const idLength = body[20] as number
  const serverKey = body.subarray(21, 21 + idLength)
  const cipher = body.subarray(21 + idLength)
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(keys.privateKey)
  const secret = ecdh.computeSecret(serverKey)
  const ikm = Buffer.from(
    hkdfSync(
      'sha256',
      secret,
      keys.authSecret,
      Buffer.concat([Buffer.from('WebPush: info\0'), keys.publicKey, serverKey]),
      32,
    ),
  )
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12))
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(cipher.subarray(cipher.length - 16))
  const plain = Buffer.concat([decipher.update(cipher.subarray(0, cipher.length - 16)), decipher.final()])
  return plain.subarray(0, plain.lastIndexOf(2)).toString('utf8')
}

/**
 * The browser's push service, as the page sees it: `pushManager.subscribe` answers with `keys` (a real push service is
 * out of reach of headless Chromium), and `getSubscription` returns it until the page unsubscribes. The key the page
 * asked for goes to `localStorage['stub.pushKey']`. `failWith` makes subscribe reject.
 */
export async function stubPushManager(page: Page, keys: StubKeys, failWith?: string): Promise<void> {
  await page.addInitScript(
    ({ keys, failWith }) => {
      const KEY = 'stub.push'
      const sub = () => {
        const stored = localStorage.getItem(KEY)
        return stored === null
          ? null
          : {
              endpoint: keys.endpoint,
              expirationTime: null,
              toJSON: () => ({ endpoint: keys.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }),
              unsubscribe: async () => {
                localStorage.removeItem(KEY)
                return true
              },
            }
      }
      PushManager.prototype.subscribe = async (options?: PushSubscriptionOptionsInit) => {
        if (failWith) throw new DOMException(failWith, 'AbortError')
        localStorage.setItem(
          'stub.pushKey',
          JSON.stringify([...new Uint8Array(options?.applicationServerKey as ArrayBuffer)]),
        )
        localStorage.setItem(KEY, '1')
        return sub() as unknown as PushSubscription
      }
      PushManager.prototype.getSubscription = async () => {
        localStorage.setItem('stub.gets', String(Number(localStorage.getItem('stub.gets') ?? 0) + 1))
        return sub() as unknown as PushSubscription
      }
    },
    { keys: { endpoint: keys.endpoint, p256dh: keys.p256dh, auth: keys.auth }, failWith },
  )
}

export interface Shown {
  title: string
  body: string
  tag: string
  url?: string
  /** When the notification was made (ms): the order the worker showed them in. */
  timestamp: number
}

/** The worker of the webmail, driven through the DevTools protocol as a push service would. */
export interface Worker {
  cdp: CDPSession
  /** Delivers a push message (an object is sent as JSON, a string as it is). */
  push(payload: unknown): Promise<void>
  /** The notifications on display. */
  shown(): Promise<Shown[]>
  /** Closes the notification with `tag`. */
  dismiss(tag: string): Promise<void>
}

/** `app`: the page runs the webmail, whose worker is awaited; false for another page of the origin (a DevTools handle). */
export async function workerOf(page: Page, app = true): Promise<Worker> {
  if (app) await page.evaluate(() => navigator.serviceWorker.ready)
  const cdp = await page.context().newCDPSession(page)
  const registrations: { registrationId: string; scopeURL: string }[] = []
  cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => registrations.push(...e.registrations))
  await cdp.send('ServiceWorker.enable')
  await expect.poll(() => registrations.find((r) => r.scopeURL.endsWith('/webmail/'))).toBeTruthy()
  const registrationId = registrations.find((r) => r.scopeURL.endsWith('/webmail/'))?.registrationId as string
  const origin = new URL(page.url()).origin
  return {
    cdp,
    push: async (payload) => {
      await cdp.send('ServiceWorker.deliverPushMessage', {
        origin,
        registrationId,
        data: typeof payload === 'string' ? payload : JSON.stringify(payload),
      })
    },
    dismiss: (tag) =>
      page.evaluate(async (tag) => {
        for (const n of (await (
          await navigator.serviceWorker.getRegistration('/webmail/')
        )?.getNotifications({ tag })) ?? [])
          n.close()
      }, tag),
    shown: () =>
      page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration('/webmail/')
        if (!registration) throw new Error('no worker registration')
        return (await registration.getNotifications()).map((n) => ({
          title: n.title,
          body: n.body,
          tag: n.tag,
          url: (n.data as { url?: string } | null)?.url,
          timestamp: (n as Notification & { timestamp: number }).timestamp,
        }))
      }),
  }
}

export const stateChange = (account: string, type = 'EmailDelivery') => ({
  '@type': 'StateChange',
  changed: { [account]: { [type]: String(Date.now()) } },
})

/**
 * Clicks "Turn on notifications" and plays the push service: the verification the server pushed to the endpoint goes to
 * the worker, and the page finishes the subscription. Returns when the page says the notifications are on.
 */
export async function turnOn(page: Page, service: PushService, keys: StubKeys, worker: Worker): Promise<Json> {
  await page.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect.poll(() => service.messages(keys).find((m) => m['@type'] === 'PushVerification')).toBeTruthy()
  const verification = service.messages(keys).find((m) => m['@type'] === 'PushVerification') as Json
  await worker.push(verification)
  await expect(page.locator('[aria-live=polite]').first()).toHaveText('Notifications are on')
  return verification
}

export const subscriptions = async (who: Who): Promise<Json[]> =>
  ((await jmap(who, [['PushSubscription/get', { ids: null }, 'p']]))[0] as Json).list

/** Where the audit keeps its screenshots of bugs (`W10_EVIDENCE_DIR`); nothing is written without it. */
export async function shot(page: Page, id: string): Promise<void> {
  const dir = process.env.W10_EVIDENCE_DIR
  if (dir) await page.screenshot({ path: `${dir}/${id}.png`, fullPage: true })
}

const DELEGATION = 'https://harakamail.com/jmap/delegation'

/** The directory id of a person, as JMAP names a principal. */
export async function principalId(as: Who, who: Who): Promise<string> {
  const [found] = await jmap(as, [
    ['Principal/query', { accountId: await accountOf(as), filter: { email: who.username } }, 'q'],
  ])
  return found?.ids[0]
}

/** What `Delegation/get` lists for `owner`. */
export async function delegations(owner: Who): Promise<Json[]> {
  const [got] = await jmap(
    owner,
    [['Delegation/get', { accountId: await accountOf(owner), ids: null }, 'd']],
    [DELEGATION],
  )
  // the "anyone" entry (free/busy for everybody) is not a delegate
  return (got?.list ?? []).filter((d: Json) => d.principalId !== 'anyone')
}

/** Gives `to` a delegation of `owner`'s account, as the Delegation tab would. */
export async function delegate(
  owner: Who,
  to: Who,
  rights: { mailbox?: string; calendar?: string; addressbook?: string },
  send: 'as' | 'on-behalf' | null = null,
): Promise<void> {
  const [set] = await jmap(
    owner,
    [
      [
        'Delegation/set',
        {
          accountId: await accountOf(owner),
          create: { d: { principalId: await principalId(owner, to), rights, send } },
        },
        'd',
      ],
    ],
    [DELEGATION],
  )
  expect(set?.created?.d, JSON.stringify(set)).toBeTruthy()
}

/** Both users of a delegation test, each new. */
export async function people(): Promise<{ owner: Who; other: Who }> {
  return { owner: await newUser('owner'), other: await newUser('aide') }
}

/** From and Sender of the messages with `subject` in `who`'s Inbox, as `from|sender`. */
export async function fromAndSender(who: Who, subject: string): Promise<string[]> {
  const account = await accountOf(who)
  const [, got] = await jmap(who, [
    ['Email/query', { accountId: account, filter: { subject, inMailbox: await inboxId(who) } }, 'q'],
    [
      'Email/get',
      {
        accountId: account,
        '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
        properties: ['from', 'sender'],
      },
      'g',
    ],
  ])
  return (got?.list ?? []).map((e: Json) => `${e.from?.[0]?.email}|${e.sender?.[0]?.email ?? ''}`).sort()
}
