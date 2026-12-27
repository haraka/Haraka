import { expect, type APIRequestContext, type Page } from '@playwright/test'
import { listRows } from './kit.ts'

export const toast = (page: Page) => page.getByRole('status')
/** The Actions button of the list header (a conversation open beside it has its own). */
export const listActions = (page: Page) =>
  page.locator('.list-head').getByRole('button', { name: 'Actions', exact: true })

/** The list row whose subject is exactly `subject`. */
export const rowOf = (page: Page, subject: string) =>
  listRows(page).filter({
    has: page
      .locator('.subject')
      .filter({ hasText: new RegExp(`^${subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }),
  })

export const subjects = (page: Page) => listRows(page).locator('.subject').allTextContents()

/** Signs in to the fake and waits for the app; unlike `fakeLogin` it does not wait for a row, so an empty Inbox works. */
export async function signIn(page: Page, hash = ''): Promise<void> {
  await page.goto(`/webmail/${hash}`)
  await page.getByLabel('Email address').fill('alice@example.com')
  await page.getByLabel('Password').fill('alice-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

export interface Delivery {
  subject: string
  from?: string
  fromEmail?: string
  text?: string
  read?: boolean
  at?: string
  inReplyTo?: string
}

/** Delivers a message into alice's Inbox of the fake (`POST /__test/deliver`); returns its JMAP id. */
export async function deliver(request: APIRequestContext, mail: Delivery): Promise<string> {
  const res = await request.post('/__test/deliver', { data: mail })
  expect(res.ok()).toBe(true)
  return ((await res.json()) as { id: string }).id
}

/** The Message-ID of a delivered message, to thread a reply with it. */
export async function messageIdOf(request: APIRequestContext, id: string): Promise<string> {
  const state = (await (await request.get('/__test/state')).json()) as { emails: { id: string; messageId: string }[] }
  const found = state.emails.find((e) => e.id === id)
  if (found === undefined) throw new Error(`no message ${id}`)
  return found.messageId
}

export interface StoredEmail {
  id: string
  subject: string
  mailboxes: string[]
  keywords: Record<string, true>
  attachments: string[]
}

/** What the fake server holds: the folders and keywords of each message. */
export async function stored(request: APIRequestContext): Promise<StoredEmail[]> {
  return ((await (await request.get('/__test/state')).json()) as { emails: StoredEmail[] }).emails
}

export const inFolder = (emails: readonly StoredEmail[], folder: string) =>
  emails.filter((e) => e.mailboxes.includes(folder)).map((e) => e.subject)
