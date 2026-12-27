import { expect, type Page } from '@playwright/test'
import { suiteLogin } from '../../webmail/phone.ts'

export const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }
export const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }
type User = typeof ALICE

const basic = (u: User) => `Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}`

export type Call = [string, Record<string, unknown>, string]
// biome-ignore lint/suspicious/noExplicitAny: a JMAP answer is read by path, whatever the method
export type Response = [string, Record<string, any>, string]

/** One JMAP request as `user` with HTTP Basic, which the suite's auth accepts beside the browser's session. */
export async function jmap(
  base: string,
  user: User,
  calls: Call[],
  using = [
    'urn:ietf:params:jmap:core',
    'urn:ietf:params:jmap:mail',
    'urn:ietf:params:jmap:submission',
    'urn:ietf:params:jmap:vacationresponse',
    'https://harakamail.com/jmap/webmail',
  ],
): Promise<[Response, ...Response[]]> {
  const res = await fetch(`${base}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basic(user), 'content-type': 'application/json' },
    body: JSON.stringify({ using, methodCalls: calls }),
  })
  if (!res.ok) throw new Error(`JMAP ${res.status}: ${await res.text()}`)
  return ((await res.json()) as { methodResponses: [Response, ...Response[]] }).methodResponses
}

export async function accountId(base: string, user: User): Promise<string> {
  const session = (await (
    await fetch(`${base}/.well-known/jmap`, { headers: { authorization: basic(user) } })
  ).json()) as {
    primaryAccounts: Record<string, string>
  }
  return session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
}

export async function mailboxByRole(base: string, user: User, role: string): Promise<string> {
  const id = await accountId(base, user)
  const [[, res]] = (await jmap(base, user, [
    ['Mailbox/get', { accountId: id, properties: ['role', 'name'] }, 'm'],
  ])) as [Response]
  const found = (res.list as { id: string; role: string | null }[]).find((m) => m.role === role)
  if (found === undefined) throw new Error(`no ${role} folder`)
  return found.id
}

export async function upload(base: string, user: User, body: Buffer | string, type: string): Promise<string> {
  const id = await accountId(base, user)
  const res = await fetch(`${base}/jmap/upload/${id}/`, {
    method: 'POST',
    headers: { authorization: basic(user), 'content-type': type },
    body: typeof body === 'string' ? body : new Uint8Array(body),
  })
  if (!res.ok) throw new Error(`upload ${res.status}`)
  return ((await res.json()) as { blobId: string }).blobId
}

export interface MailSpec {
  subject: string
  from?: { name?: string | null; email: string }[]
  to?: { name?: string | null; email: string }[]
  cc?: { name?: string | null; email: string }[]
  bcc?: { name?: string | null; email: string }[]
  replyTo?: { name?: string | null; email: string }[]
  text?: string
  html?: string
  seen?: boolean
  keywords?: Record<string, boolean>
  receivedAt?: string
  /** Extra header properties, e.g. `{ 'header:List-Unsubscribe:asText': '<https://x>' }`. */
  headers?: Record<string, unknown>
  attachments?: { blobId: string; type: string; name: string; disposition?: string; cid?: string }[]
  mailboxIds?: string[]
  messageId?: string
  inReplyTo?: string
}

/** Puts a message into a folder of `user` (their Inbox by default) and returns its id. */
export async function addMail(base: string, user: User, spec: MailSpec): Promise<string> {
  const id = await accountId(base, user)
  const inbox = spec.mailboxIds ?? [await mailboxByRole(base, user, 'inbox')]
  const email: Record<string, unknown> = {
    mailboxIds: Object.fromEntries(inbox.map((m) => [m, true])),
    keywords: { ...(spec.seen === false ? {} : { $seen: true }), ...spec.keywords },
    from: spec.from ?? [{ name: 'Nina Sender', email: 'nina@example.net' }],
    to: spec.to ?? [{ name: null, email: user.username }],
    ...(spec.cc ? { cc: spec.cc } : {}),
    ...(spec.bcc ? { bcc: spec.bcc } : {}),
    ...(spec.replyTo ? { replyTo: spec.replyTo } : {}),
    subject: spec.subject,
    receivedAt: spec.receivedAt ?? new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    ...(spec.html === undefined
      ? { textBody: [{ partId: 't', type: 'text/plain' }], bodyValues: { t: { value: spec.text ?? 'Hello.' } } }
      : { htmlBody: [{ partId: 'h', type: 'text/html' }], bodyValues: { h: { value: spec.html } } }),
    ...(spec.attachments ? { attachments: spec.attachments } : {}),
    ...(spec.messageId ? { messageId: [spec.messageId] } : {}),
    ...(spec.inReplyTo ? { inReplyTo: [spec.inReplyTo], references: [spec.inReplyTo] } : {}),
    ...spec.headers,
  }
  const [[name, res]] = (await jmap(base, user, [['Email/set', { accountId: id, create: { m: email } }, 's']])) as [
    Response,
  ]
  const created = res.created?.m as { id: string } | undefined
  if (name !== 'Email/set' || created === undefined) throw new Error(`Email/set failed: ${JSON.stringify(res)}`)
  return created.id
}

export interface StoredEmail {
  id: string
  subject: string
  keywords: Record<string, boolean>
  mailboxIds: Record<string, boolean>
  [key: string]: unknown
}

/** Every email of `user` whose subject contains `subject` (any folder), with the extra properties asked for. */
export async function findEmails(
  base: string,
  user: User,
  subject: string,
  properties: string[] = [],
): Promise<StoredEmail[]> {
  const id = await accountId(base, user)
  const [, [, got]] = (await jmap(base, user, [
    ['Email/query', { accountId: id, filter: { text: subject }, limit: 50 }, 'q'],
    [
      'Email/get',
      {
        accountId: id,
        '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
        properties: ['subject', 'keywords', 'mailboxIds', ...properties],
        fetchTextBodyValues: true,
        fetchHTMLBodyValues: true,
      },
      'g',
    ],
  ])) as [Response, Response]
  return (got.list as StoredEmail[]).filter((e) => e.subject.includes(subject))
}

/** A subject no other test uses, so the tests of two workers do not meet in the one suite. */
export const unique = (stem: string): string => `${stem} ${Math.random().toString(36).slice(2, 8)}`

export async function loginSuite(page: Page, browserName: string, user: User = ALICE, hash = ''): Promise<void> {
  await suiteLogin(page, browserName, user, hash)
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

/** Shows the results of a search by its address: a phone keeps the search box behind a button. */
export async function searchFor(page: Page, query: string): Promise<void> {
  await page.evaluate((q) => {
    location.hash = `#/search/${encodeURIComponent(q)}`
  }, query)
  await expect(page).toHaveURL(/#\/search\//)
}

/** Opens the Settings tab the way a person does on a desktop, and by its address on a phone, where Settings is in a menu. */
export async function openTab(page: Page, tab: string, hash: string): Promise<void> {
  if ((page.viewportSize()?.width ?? 1400) > 700) {
    await page.getByRole('button', { name: 'Settings' }).click()
    await page.getByRole('button', { name: tab, exact: true }).click()
  } else await page.goto(`/webmail/${hash}`)
  await expect(page).toHaveURL(new RegExp(`${hash.replace(/[#/]/g, (c) => `\\${c}`)}$`))
}

/** Opens the conversation whose subject is `subject`: finds it with the search box and clicks its row. */
export async function openMail(page: Page, subject: string): Promise<void> {
  await searchFor(page, `subject:"${subject}"`)
  const row = page.locator('.row:not(.placeholder)').filter({ hasText: subject })
  await expect(row).toHaveCount(1)
  await row.click()
  await expect(page.locator('.thread-subject')).toHaveText(subject)
}

export interface StoredIdentity {
  id: string
  name: string
  email: string
  replyTo: { name: string | null; email: string }[] | null
  textSignature: string
}

export async function identities(base: string, user: User): Promise<StoredIdentity[]> {
  const id = await accountId(base, user)
  const [[, res]] = (await jmap(base, user, [['Identity/get', { accountId: id }, 'i']])) as [Response]
  return res.list as StoredIdentity[]
}

export async function patchIdentity(
  base: string,
  user: User,
  identityId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const id = await accountId(base, user)
  const [[, res]] = (await jmap(base, user, [
    ['Identity/set', { accountId: id, update: { [identityId]: patch } }, 'u'],
  ])) as [Response]
  if (res.notUpdated?.[identityId]) throw new Error(`Identity/set: ${JSON.stringify(res.notUpdated)}`)
}

/** Every identity of `user` back to no Reply-To, no signature and the name `Alice`/`Bob`. */
export async function resetIdentities(base: string, user: User, name: string): Promise<StoredIdentity[]> {
  for (const i of await identities(base, user))
    await patchIdentity(base, user, i.id, { name, replyTo: null, textSignature: '' })
  return identities(base, user)
}

/** Writes and sends a plain message from the open mail screen; waits for the server to accept it. */
export async function sendMessage(
  page: Page,
  m: { to: string; subject: string; body: string; fromId?: string },
): Promise<void> {
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=to]').fill(m.to)
  await compose.locator('input[name=subject]').fill(m.subject)
  await compose.getByLabel('Message').fill(m.body)
  if (m.fromId !== undefined) await compose.getByLabel('From').selectOption({ value: m.fromId })
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(compose).toHaveCount(0)
  await expect(page.getByRole('status').filter({ hasText: 'Message sent' })).toBeVisible()
}
