import { expect, type Page } from '@playwright/test'
import { Api, ALICE, BOB, openFiles, sandbox } from '../../webmail/files-support.ts'
import type { Browser } from '@playwright/test'

export {
  Api,
  ALICE,
  BOB,
  EDIT,
  MANAGE,
  openFiles,
  READ,
  rowNamed,
  rowsOf,
  sandbox,
  smallUser,
} from '../../webmail/files-support.ts'
export type { User } from '../../webmail/files-support.ts'

/**
 * Everything on a page that would show a person or a log that something broke: page errors, console errors, failed
 * requests and 4xx/5xx answers of the server. `expected` lists patterns of the failures a test causes on purpose.
 */
export function watch(page: Page, expected: readonly RegExp[] = []): { problems: string[]; allow(re: RegExp): void } {
  const problems: string[] = []
  const allowed = [...expected]
  const record = (text: string): void => {
    if (!allowed.some((re) => re.test(text))) problems.push(text)
  }
  page.on('pageerror', (e) => record(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    // the session probe before sign-in answers 401 once
    if (m.type() === 'error' && !/401/.test(m.text())) record(`console: ${m.text()}`)
  })
  page.on('requestfailed', (r) => {
    // a push stream that the page or a test closes ends as a failure too
    if (/eventsource/.test(r.url())) return
    record(`requestfailed: ${r.method()} ${r.url()} ${r.failure()?.errorText ?? ''}`)
  })
  page.on('response', (r) => {
    if (r.status() >= 400 && r.status() !== 401) record(`http ${r.status()}: ${r.request().method()} ${r.url()}`)
  })
  return { problems, allow: (re) => allowed.push(re) }
}

/** The tray of uploads, which is on every screen. */
export const tray = (page: Page) => page.getByRole('region', { name: 'Uploads' })

/** Files into the hidden picker of the list. */
export const pick = (page: Page, ...files: { name: string; mimeType?: string; buffer: Buffer }[]) =>
  page.locator('.files-list input[type=file]').setInputFiles(files.map((f) => ({ mimeType: 'text/plain', ...f })))

export const names = (page: Page) => page.locator('.files-row:not(.placeholder):not(.new-folder-row) .files-name')

/** The names on screen, in order. */
export async function expectNames(page: Page, expected: string[]): Promise<void> {
  await expect(names(page)).toHaveText(expected)
}

/** Changes the filenode account capability the page reads at start (a server with other limits or sort options). */
export async function patchFilenodeCapability(page: Page, patch: Record<string, unknown>): Promise<void> {
  await page.route('**/.well-known/jmap', async (route) => {
    const res = await route.fetch()
    const session = await res.json()
    for (const account of Object.values<{ accountCapabilities: Record<string, Record<string, unknown>> }>(
      session.accounts,
    ))
      Object.assign(account.accountCapabilities['urn:ietf:params:jmap:filenode'] ?? {}, patch)
    await route.fulfill({ response: res, json: session })
  })
}

/** A File with chosen `modified` and `created` times, for the sorts by date. */
export async function putDated(
  api: Api,
  parentId: string,
  name: string,
  modified: string,
  size = 1,
  created = modified,
): Promise<string> {
  const blobId = await api.upload(Api.bytes(size))
  const res = await api.call<{ created?: Record<string, { id: string }>; notCreated?: unknown }>('FileNode/set', {
    create: { f: { '@type': 'File', parentId, name, blobId, modified, created } },
  })
  const id = res.created?.f?.id
  if (id === undefined) throw new Error(`putDated ${name}: ${JSON.stringify(res.notCreated)}`)
  return id
}

/** alice's sandbox folder, shared with bob at `rights` and shown in bob's lists; `done` takes the share away. */
export async function sharedWithBob(label: string, rights: Record<string, boolean>) {
  const [alice, bob] = await Promise.all([Api.as(ALICE), Api.as(BOB)])
  const bobId = await alice.principalId('bob')
  const box = await sandbox(alice, label)
  await alice.share(box.id, bobId, rights)
  await bob.subscribe(alice.accountId, box.id)
  return {
    alice,
    bob,
    box,
    hashForBob: `#/account/${alice.accountId}/files/folder/${box.id}`,
    done: () => alice.share(box.id, bobId, null),
  }
}

/** A second signed-in browser: bob. The caller closes `page.context()`. */
export async function bobPage(browser: Browser, browserName: string, hash: string): Promise<Page> {
  const page = await (await browser.newContext({ serviceWorkers: 'block' })).newPage()
  await openFiles(page, browserName, hash, BOB)
  return page
}
