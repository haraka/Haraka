import { expect, type Page, test } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { type User, baseUrl, rowNamed } from '../../webmail/files-support.ts'

const OPERATOR: User = { username: 'admin@suite.test', password: 'admin-dev-password' }
const EVIDENCE = '/Users/matt/Dev/research/haraka-e2e-audit-2026/evidence/w6-filters'

let counter = 0

/** A user of their own (no storage limit unless `storage` is given): for tests that empty the Trash or fill quota. */
export async function freshUser(storage: number | null = null): Promise<User> {
  const login = await fetch(`${baseUrl()}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(OPERATOR),
  })
  const { csrfToken } = (await login.json()) as { csrfToken: string }
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string
  const username = `filb${Date.now().toString(36)}${++counter}@suite.test`
  const password = 'plain-user-password-1'
  const res = await fetch(`${baseUrl()}/api/v1/directory/principals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrfToken },
    body: JSON.stringify({
      name: username,
      emails: [username],
      password,
      ...(storage === null ? {} : { quota: { storage, messages: null, mailboxes: null } }),
    }),
  })
  if (res.status !== 201) throw new Error(`creating ${username}: ${res.status} ${await res.text()}`)
  return { username, password }
}

/** Console errors, page errors, failed requests and 4xx/5xx answers of the page; `ignore` is for what a test causes on purpose. */
export function watch(page: Page, ignore: readonly RegExp[] = []): { problems: string[] } {
  const found = { problems: [] as string[] }
  const note = (text: string): void => {
    if (!ignore.some((re) => re.test(text))) found.problems.push(text)
  }
  page.on('pageerror', (e) => note(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    // the session probe before sign-in is an expected 401
    if (m.type() === 'error' && !/401/.test(m.text())) note(`console: ${m.text()}`)
  })
  page.on('requestfailed', (r) => {
    const why = r.failure()?.errorText ?? ''
    // WebKit signs in through a route that withholds the endless push stream (suiteLogin)
    if (r.url().includes('/jmap/eventsource') && why === 'Blocked by Web Inspector') return
    note(`requestfailed: ${r.method()} ${r.url()} ${why}`)
  })
  page.on('response', (r) => {
    if (r.status() >= 400 && r.status() !== 401) note(`response ${r.status()}: ${r.request().method()} ${r.url()}`)
  })
  return found
}

/** A screenshot for the audit report, named by the bug id. */
export async function evidence(page: Page, id: string): Promise<void> {
  await mkdir(EVIDENCE, { recursive: true })
  await page.screenshot({ path: `${EVIDENCE}/${id}.png`, scale: 'css' })
}

/** A new load of the page at `hash`: the model starts again, with no answer to an earlier change still on its way. */
export async function reopen(page: Page, hash: string): Promise<void> {
  await page.goto('about:blank')
  await page.goto(`/webmail/${hash}`)
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
}

export const toast = (page: Page) => page.locator('.toast')

/** A synthetic drag of the row `name` onto `target`; `alt` is the copy modifier. Chromium only (a DataTransfer is built by hand). */
export async function dragRow(
  page: Page,
  name: string,
  target: ReturnType<Page['locator']>,
  options: { alt?: boolean; drop?: boolean } = {},
): Promise<void> {
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer())
  await rowNamed(page, name).dispatchEvent('dragstart', { dataTransfer })
  await target.dispatchEvent('dragover', { dataTransfer, altKey: options.alt === true })
  if (options.drop !== false) await target.dispatchEvent('drop', { dataTransfer, altKey: options.alt === true })
}

/**
 * Marks the test as a known product bug: it keeps asserting the correct behaviour and is expected to fail.
 * `FIL_B_BUGS=off` runs it as a plain test, to read the failure.
 */
export function knownBug(id: string, text: string): void {
  test.fail(process.env.FIL_B_BUGS !== 'off', `BUG w6-filters-${id}: ${text}`)
}
