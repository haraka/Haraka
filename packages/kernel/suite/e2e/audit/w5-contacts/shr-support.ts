import { mkdirSync } from 'node:fs'
import type { Locator, Page } from '@playwright/test'
import { suiteLogin } from '../../webmail/phone.ts'
import { admin, expect, type Jmap, type Json, test as base, type User, unique } from './support.ts'

/** `test` with `open`: another signed-in person in a context of their own, closed after the test (each person may hold only four concurrent requests). */
export const test = base.extend<{ open: (user: User, hash?: string) => Promise<Page> }>({
  open: async ({ browser, browserName, noise }, use, info) => {
    const contexts: { close(): Promise<void> }[] = []
    await use(async (user, hash = '') => {
      const context = await browser.newContext(info.project.use)
      contexts.push(context)
      const page = await context.newPage()
      page.on('pageerror', (e) => noise.seen.push(`pageerror: ${e.message}`))
      page.on('console', (m) => {
        if (m.type() === 'error' && !/\b401\b/.test(m.text())) noise.seen.push(`console: ${m.text()}`)
      })
      await suiteLogin(page, browserName, user, hash)
      return page
    })
    for (const c of contexts) await c.close()
  },
})

/** A fresh account with a display name, so the Share dialog reads `name <address>`. */
export async function newPerson(label: string, displayName: string): Promise<User> {
  const username = `${unique(label)}@suite.test`
  const password = 'plain-user-password-1'
  await admin('POST', '/directory/principals', { name: username, emails: [username], password, displayName })
  return { username, password }
}

/** A group of the directory with the users as members (the share dialog lists it as `Group: <name>`). */
export async function newGroup(label: string, members: readonly User[] = []): Promise<{ id: string; name: string }> {
  const name = `${unique(label)}@suite.test`
  const group = await admin('POST', '/directory/principals', { kind: 'group', name, emails: [name] })
  if (members.length) {
    const ids: string[] = []
    for (const m of members)
      ids.push(
        ((await admin('GET', `/directory/principals?search=${encodeURIComponent(m.username)}`)).items[0] as Json).id,
      )
    await admin('PATCH', `/directory/principals/${group.id}`, { members: ids })
  }
  return { id: group.id as string, name }
}

export type Kind = 'Mailbox' | 'Calendar' | 'AddressBook'

/** The `shareWith` map of an object of the user's own account, as the server stores it. */
export async function shareWithOf(j: Jmap, type: Kind, id: string, accountId?: string): Promise<Record<string, Json>> {
  const acc = accountId ?? (type === 'AddressBook' ? j.contacts : type === 'Calendar' ? j.calendars : j.mail)
  const res = await j.call(`${type}/get`, { accountId: acc, ids: [id], properties: ['shareWith'] })
  return res.list[0]?.shareWith ?? {}
}

export async function createFolder(j: Jmap, name: string): Promise<string> {
  return (await j.set('Mailbox/set', { accountId: j.mail, create: { m: { name } } })).m as string
}

export async function createCalendar(j: Jmap, name: string): Promise<string> {
  return (await j.set('Calendar/set', { accountId: j.calendars, create: { c: { name } } })).c as string
}

/** A message straight into a mailbox (of any account the user may add to). */
export async function putMail(j: Jmap, accountId: string, mailbox: string, subject: string): Promise<void> {
  await j.set('Email/set', {
    accountId,
    create: {
      e: {
        mailboxIds: { [mailbox]: true },
        from: [{ name: 'Dana Scully', email: 'dana@example.org' }],
        to: [{ email: j.user.username }],
        subject,
        textBody: [{ partId: 't', type: 'text/plain' }],
        bodyValues: { t: { value: `${subject} body` } },
      },
    },
  })
}

export const bell = (page: Page): Locator => page.getByRole('button', { name: /^Sharing notifications/ })

/** The Share dialog of an object of the page's own account. */
export const shareDialog = (page: Page, kind: 'folder' | 'calendar' | 'address book', name: string): Locator =>
  page.getByRole('dialog', { name: `Share ${kind} “${name}”` })

/** Types in the dialog's search field and waits until the debounced search has answered with `person`. */
export async function pickPerson(dialog: Locator, query: string, person: string | RegExp): Promise<void> {
  await dialog.getByLabel('Find people or groups').fill(query)
  await dialog.getByRole('button', { name: person }).click()
}

export async function appReady(page: Page): Promise<void> {
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

/** The principal id others share with (RFC 9670), found by text. */
export async function principalOf(j: Jmap, text: string): Promise<string> {
  const q = await j.call('Principal/query', { accountId: j.mail, filter: { text } })
  const id = q.ids[0] as string | undefined
  if (id === undefined) throw new Error(`no principal for ${text}`)
  return id
}

const EVIDENCE = '/Users/matt/Dev/research/haraka-e2e-audit-2026/evidence/w5-contacts'

/** The screenshot that goes with a bug report. */
export async function evidence(page: Page, bug: string): Promise<void> {
  mkdirSync(EVIDENCE, { recursive: true })
  await page.screenshot({ path: `${EVIDENCE}/${bug}.png` })
}

const f = (names: readonly string[], on: readonly string[]): Record<string, boolean> =>
  Object.fromEntries(names.map((n) => [n, on.includes(n)]))
const MAIL = [
  'mayReadItems',
  'mayAddItems',
  'mayRemoveItems',
  'maySetSeen',
  'maySetKeywords',
  'mayCreateChild',
  'mayRename',
  'mayDelete',
  'maySubmit',
  'mayShare',
]
const CAL = [
  'mayReadFreeBusy',
  'mayReadItems',
  'mayWriteAll',
  'mayWriteOwn',
  'mayUpdatePrivate',
  'mayRSVP',
  'mayShare',
  'mayDelete',
]
const BOOK = ['mayRead', 'mayWrite', 'mayShare', 'mayDelete']

/** The complete JMAP rights object of each level of the Share dialog, as a client sets it over JMAP. */
export const FULL: Record<Kind, Record<string, Record<string, boolean>>> = {
  Mailbox: {
    read: f(MAIL, ['mayReadItems', 'maySetSeen']),
    write: f(MAIL, [
      'mayReadItems',
      'mayAddItems',
      'mayRemoveItems',
      'maySetSeen',
      'maySetKeywords',
      'mayCreateChild',
      'maySubmit',
    ]),
    manage: f(MAIL, MAIL),
  },
  Calendar: {
    freeBusy: f(CAL, ['mayReadFreeBusy']),
    read: f(CAL, ['mayReadFreeBusy', 'mayReadItems', 'mayUpdatePrivate']),
    respond: f(CAL, ['mayReadFreeBusy', 'mayReadItems', 'mayUpdatePrivate', 'mayRSVP']),
    write: f(CAL, ['mayReadFreeBusy', 'mayReadItems', 'mayWriteAll', 'mayWriteOwn', 'mayUpdatePrivate', 'mayRSVP']),
    manage: f(CAL, CAL),
  },
  AddressBook: {
    read: f(BOOK, ['mayRead']),
    write: f(BOOK, ['mayRead', 'mayWrite']),
    manage: f(BOOK, BOOK),
  },
}

/** Marks the test as a known product bug: it must fail until the product is fixed. `SHR_RAW=1` runs it as a plain test to see how it fails. */
export function bug(description: string): void {
  test.fail(process.env.SHR_RAW === undefined, `BUG ${description}`)
}

const DELEGATION = 'https://harakamail.com/jmap/delegation'

/** A `Delegation/*` call as the user (the shared `Jmap` helper does not declare the delegation capability). */
export async function delegationCall(j: Jmap, method: string, args: Record<string, unknown>): Promise<Json> {
  const res = await fetch(`${process.env.WEBMAIL_SUITE_URL}/jmap/api`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${j.user.username}:${j.user.password}`).toString('base64')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', DELEGATION],
      methodCalls: [[method, { accountId: j.mail, ...args }, 'a']],
    }),
  })
  const [name, body] = ((await res.json()) as { methodResponses: [string, Json, string][] }).methodResponses[0] as [
    string,
    Json,
    string,
  ]
  if (name === 'error' || body.notCreated || body.notUpdated || body.notDestroyed)
    throw new Error(`${method}: ${JSON.stringify(body)}`)
  return body
}

/** From and Sender of the messages with `subject` in the user's inbox. */
export async function fromAndSender(j: Jmap, subject: string): Promise<string[]> {
  const boxes = (await j.call('Mailbox/get', { accountId: j.mail, ids: null })).list as Json[]
  const inbox = boxes.find((m) => m.role === 'inbox')?.id
  const q = await j.call('Email/query', { accountId: j.mail, filter: { subject, inMailbox: inbox } })
  const got = await j.call('Email/get', { accountId: j.mail, ids: q.ids, properties: ['from', 'sender'] })
  return (got.list as Json[]).map((e) => `${e.from?.[0]?.email}|${e.sender?.[0]?.email ?? ''}`).sort()
}

/** Types in a share dialog's search field and waits for the answer to that very text, so an empty result is a real answer. */
export async function searchFor(page: Page, field: Locator, text: string): Promise<void> {
  const answered = page.waitForResponse(
    (r) => r.url().includes('/jmap/api') && (r.request().postData() ?? '').includes(`"text":${JSON.stringify(text)}`),
  )
  await field.fill(text)
  await answered
}
