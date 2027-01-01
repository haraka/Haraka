import { expect, type Page, test } from '@playwright/test'
import {
  ALICE,
  Api,
  bobPage,
  EDIT,
  openFiles,
  pick,
  rowNamed,
  rowsOf,
  sandbox,
  sharedWithBob,
  smallUser,
  tray,
  watch,
} from './fil-a-support.ts'

test.use({ serviceWorkers: 'block' })

const api = () => Api.as(ALICE)
const item = (page: Page, name: string) => tray(page).locator('.upload-item', { hasText: name })
const uploadRequests = (page: Page): string[] => {
  const seen: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/jmap/upload/')) seen.push(r.url())
  })
  return seen
}

test('WM-FIL-025: Upload opens the file picker from the toolbar, Shift+U, the sidebar New menu and the list menu; files go to the folder on screen', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'upload-entry')
  const sub = await a.mkdir(box.id, 'Target')
  const bad = watch(page)
  await openFiles(page, browserName, `#/files/folder/${sub}`)
  const choose = async (open: () => Promise<void>, name: string) => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), open()])
    expect(chooser.isMultiple()).toBe(true)
    await chooser.setFiles([{ name, mimeType: 'text/plain', buffer: Buffer.from(name) }])
    await expect(rowNamed(page, name)).toBeVisible()
    expect(await a.find(sub, name)).toBeTruthy()
    expect(await a.find(box.id, name)).toBeUndefined()
  }
  const upload = page.getByRole('button', { name: 'Upload', exact: true })
  await expect(upload).toHaveAttribute('title', 'Upload files (Shift+U)')
  await choose(() => upload.click(), 'by-button.txt')
  await page.locator('.files-items').focus()
  await choose(() => page.keyboard.press('Shift+U'), 'by-key.txt')
  await choose(async () => {
    await page.getByRole('navigation', { name: 'Files' }).getByRole('button', { name: 'New' }).click()
    await page.getByRole('menuitem', { name: 'Upload files' }).click()
  }, 'by-sidebar.txt')
  await choose(async () => {
    await page.locator('.files-items').click({ button: 'right', position: { x: 300, y: 500 } })
    await page.getByRole('menuitem', { name: 'Upload files…' }).click()
  }, 'by-menu.txt')
  expect(bad.problems).toEqual([])
})

test('WM-FIL-027: the tray folds and opens, shows the summary, dismisses single items, closes when idle and clears finished items by itself', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'tray')
  await openFiles(page, browserName, box.hash)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/upload/**', async (route) => {
    if (route.request().postData() === 'hold') await held
    return route.fallback()
  })
  await pick(
    page,
    { name: 'held.txt', buffer: Buffer.from('hold') },
    { name: 'one.txt', buffer: Buffer.from('1') },
    { name: 'two.txt', buffer: Buffer.from('2') },
  )
  const title = tray(page).locator('.upload-title')
  await expect(title).toHaveText(/^Uploading \d of 3 · \d+(\.\d+)?%$/)
  await expect(tray(page).locator('.upload-item')).toHaveCount(3)
  // nothing can be closed while something is on its way
  await expect(tray(page).getByRole('button', { name: 'Close the upload list' })).toHaveCount(0)
  await expect(title).toHaveAttribute('aria-expanded', 'true')
  await title.click()
  await expect(title).toHaveAttribute('aria-expanded', 'false')
  await expect(tray(page).locator('.upload-item')).toHaveCount(0)
  await title.click()
  await expect(tray(page).locator('.upload-item')).toHaveCount(3)
  await expect(rowNamed(page, 'two.txt')).toBeVisible()
  await expect(item(page, 'one.txt')).toContainText('Added')
  await expect(item(page, 'held.txt').getByRole('button', { name: 'Cancel held.txt' })).toBeVisible()
  // a finished item can be dismissed on its own
  await item(page, 'one.txt').getByRole('button', { name: 'Dismiss one.txt' }).click()
  await expect(tray(page).locator('.upload-item')).toHaveCount(2)
  await expect(page.locator('.upload-tray .vh[aria-live=polite]')).toHaveText(/^Uploading 2 of 2/)
  release()
  await page.unroute('**/jmap/upload/**')
  await expect(title).toHaveText('Uploaded 2 files')
  await expect(page.locator('.upload-tray .vh[aria-live=polite]')).toHaveText('Uploaded 2 files')
  await tray(page).getByRole('button', { name: 'Close the upload list' }).click()
  await expect(tray(page)).toHaveCount(0)

  // finished items leave the list by themselves after ten seconds
  await pick(page, { name: 'self.txt', buffer: Buffer.from('s') })
  await expect(item(page, 'self.txt')).toContainText('Added')
  await expect(tray(page)).toHaveCount(0, { timeout: 15_000 })
  await expect(rowNamed(page, 'self.txt')).toBeVisible()
})

test('WM-FIL-029: after the connection returns, an upload that failed for lack of a network starts again from the start, at most three times', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'resume')
  await openFiles(page, browserName, box.hash)
  const requests = uploadRequests(page)
  await page.route('**/jmap/upload/**', (route) => route.abort('connectionreset'))
  await pick(page, { name: 'again.txt', buffer: Buffer.from('payload') })
  await expect(item(page, 'again.txt')).toContainText('Cannot reach the server')
  expect(requests).toHaveLength(1)
  const reconnect = async () => {
    const opened = page.waitForResponse((r) => r.url().includes('/jmap/eventsource'))
    await page.evaluate(() => {
      dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
    await opened
  }
  await reconnect()
  await expect.poll(() => requests.length).toBe(2)
  await expect(item(page, 'again.txt')).toContainText('Cannot reach the server')
  await reconnect()
  await expect.poll(() => requests.length).toBe(3)
  await expect(item(page, 'again.txt')).toContainText('Cannot reach the server')
  // the third failure is the last: another reconnect leaves the item for the person to retry
  await reconnect()
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(requests).toHaveLength(3)
  await expect(item(page, 'again.txt').getByRole('button', { name: 'Retry' })).toBeVisible()

  // a network that returns before the cap: the whole file is sent again and arrives
  await page.unroute('**/jmap/upload/**')
  await item(page, 'again.txt').getByRole('button', { name: 'Retry' }).click()
  await expect(rowNamed(page, 'again.txt')).toBeVisible()
  expect(await a.find(box.id, 'again.txt')).toBeTruthy()
})

test('WM-FIL-029: when only the last step failed for lack of a network, the reconnect repeats that step and does not send the bytes again', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'resume-commit')
  await openFiles(page, browserName, box.hash)
  const requests = uploadRequests(page)
  let failing = true
  await page.route('**/jmap/api', async (route) => {
    if (failing && (route.request().postData() ?? '').includes('"create"')) return route.abort('connectionreset')
    return route.fallback()
  })
  await pick(page, { name: 'commit-later.txt', buffer: Buffer.from('payload') })
  await expect(item(page, 'commit-later.txt')).toContainText('Cannot reach the server')
  expect(requests).toHaveLength(1)
  expect(await a.find(box.id, 'commit-later.txt')).toBeUndefined()
  failing = false
  const opened = page.waitForResponse((r) => r.url().includes('/jmap/eventsource'))
  await page.evaluate(() => {
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
    dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  })
  await opened
  await expect(rowNamed(page, 'commit-later.txt')).toBeVisible()
  expect(requests).toHaveLength(1)
  expect(await a.find(box.id, 'commit-later.txt')).toBeTruthy()
})

test('WM-FIL-030: file names the server cannot take are refused before any request', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'badnames')
  await openFiles(page, browserName, box.hash)
  const requests = uploadRequests(page)
  const bad: [name: string, reason: string][] = [
    ['trailing.', 'A name cannot end with a dot or a space.'],
    ['what?.txt', 'A name cannot contain “?”.'],
    ['pipe|name.txt', 'A name cannot contain “|”.'],
    [`${'x'.repeat(260)}.txt`, 'That name is too long.'],
    ['..', '“.” and “..” cannot be used as names.'],
  ]
  await pick(page, ...bad.map(([name]) => ({ name, buffer: Buffer.from('x') })))
  await expect(tray(page).locator('.upload-item')).toHaveCount(bad.length)
  for (const [name, reason] of bad) {
    const row = tray(page).locator('.upload-item', { hasText: reason })
    await expect(row, name).toHaveCount(1)
    await expect(row.locator('.upload-state')).toHaveAttribute('role', 'alert')
    await expect(row.locator('.upload-state')).toContainText('“')
  }
  await expect(tray(page).locator('.upload-title')).toHaveText('5 could not be uploaded')
  await expect(tray(page).locator('.upload-item[data-state=refused]')).toHaveCount(bad.length)
  expect(requests).toEqual([])
  expect(await a.children(box.id)).toEqual([])
  await expect(rowsOf(page)).toHaveCount(0)
})

test('WM-FIL-030: a name with a slash is refused too', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'slash')
  await openFiles(page, browserName, box.hash)
  const requests = uploadRequests(page)
  // the page makes the File itself: the browser may rewrite a "/" in a picked file's name
  await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>('.files-list input[type=file]') as HTMLInputElement
    const dt = new DataTransfer()
    dt.items.add(new File(['x'], 'a/b.txt', { type: 'text/plain' }))
    input.files = dt.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await expect(tray(page).locator('.upload-item')).toHaveCount(1)
  const state = await tray(page).locator('.upload-item .upload-state').textContent()
  expect(state).toMatch(/^“.+”: A name cannot contain “\/”\.$/)
  expect(requests).toEqual([])
})

test('WM-FIL-032: when the server has too many uploads at once, files wait and try again with growing pauses; after the last try the item says the server is busy and Retry works', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'busy')
  await page.clock.install()
  await openFiles(page, browserName, box.hash)
  const requests = uploadRequests(page)
  let busy = true
  await page.route('**/jmap/upload/**', (route) =>
    busy
      ? route.fulfill({
          status: 400,
          contentType: 'application/problem+json',
          json: {
            type: 'urn:ietf:params:jmap:error:limit',
            status: 400,
            detail: 'too many concurrent uploads',
            limit: 'maxConcurrentUpload',
          },
        })
      : route.fallback(),
  )
  await pick(page, { name: 'busy.txt', buffer: Buffer.from('b') })
  // the pauses are 1, 2, 4, 8 and 16 seconds: the page's clock skips them
  for (let sent = 1; sent <= 6; sent++) {
    await expect.poll(() => requests.length).toBe(sent)
    if (sent < 6) {
      await expect(item(page, 'busy.txt')).toContainText('Waiting')
      await page.clock.fastForward(17_000)
    }
  }
  await expect(item(page, 'busy.txt')).toContainText('The server is busy. Try again.')
  expect(await a.find(box.id, 'busy.txt')).toBeUndefined()
  busy = false
  await item(page, 'busy.txt').getByRole('button', { name: 'Retry' }).click()
  await expect(rowNamed(page, 'busy.txt')).toBeVisible()
})

test('WM-FIL-033: Cancel all and Esc skip every file that clashes and leave the old files alone; Replace for all replaces the rest and the old files go to the Trash', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'clash-more')
  const olds = new Map<string, string>()
  for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) olds.set(n, await a.put(box.id, `${n}.txt`, `old ${n}`, 'text/plain'))
  await openFiles(page, browserName, box.hash)
  const dialog = page.getByRole('dialog', { name: /already exists/ })
  const files = (...ns: string[]) => ns.map((n) => ({ name: `${n}.txt`, buffer: Buffer.from(`brand new ${n}`) }))

  await pick(page, ...files('a', 'b'))
  await expect(dialog).toContainText('a.txt')
  await dialog.getByRole('button', { name: 'Cancel all' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(tray(page).locator('.upload-item[data-state=canceled]')).toHaveCount(2)
  await expect(rowNamed(page, 'a.txt')).toContainText('5 B')
  await expect(rowNamed(page, 'b.txt')).toContainText('5 B')

  await tray(page).getByRole('button', { name: 'Close the upload list' }).click()
  await pick(page, ...files('c', 'd'))
  await expect(dialog).toContainText('c.txt')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(tray(page).locator('.upload-item[data-state=canceled]')).toHaveCount(2)
  await expect(rowNamed(page, 'c.txt')).toContainText('5 B')

  await tray(page).getByRole('button', { name: 'Close the upload list' }).click()
  await pick(page, ...files('e', 'f'))
  await dialog.getByLabel('Replace').check()
  await dialog.getByLabel('Do this for the next 1 conflict').check()
  await dialog.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(rowNamed(page, 'e.txt')).toContainText('11 B')
  await expect(rowNamed(page, 'f.txt')).toContainText('11 B')
  const trash = (await a.children(null)).find((n) => n.name === 'Trash')
  const inTrash = (await a.children(trash?.id ?? null)).map((n) => n.id)
  expect(inTrash).toContain(olds.get('e'))
  expect(inTrash).toContain(olds.get('f'))
  expect(inTrash).not.toContain(olds.get('a'))
})

test('WM-FIL-034: the Replace note says the old file goes to the Trash, or that it is deleted for good where the Trash cannot be used', async ({
  page,
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'two browser contexts')
  const a = await api()
  const box = await sandbox(a, 'replace-note')
  await a.put(box.id, 'plan.txt', 'old plan')
  await openFiles(page, browserName, box.hash)
  await pick(page, { name: 'plan.txt', buffer: Buffer.from('new plan, longer') })
  const dialog = page.getByRole('dialog', { name: /already exists/ })
  await dialog.getByLabel('Replace').check()
  await expect(dialog).toContainText('The old file goes to the Trash.')
  await dialog.getByRole('button', { name: 'Cancel all' }).click()

  const share = await sharedWithBob('replace-note-shared', EDIT)
  try {
    await share.alice.put(share.box.id, 'plan.txt', 'old plan')
    const bob = await bobPage(browser, browserName, share.hashForBob)
    await pick(bob, { name: 'plan.txt', buffer: Buffer.from('new plan, longer') })
    const shared = bob.getByRole('dialog', { name: /already exists/ })
    await shared.getByLabel('Replace').check()
    await expect(shared).toContainText('The old file is deleted for good.')
    await expect(shared).not.toContainText('Trash')
    await shared.getByRole('button', { name: 'Continue' }).click()
    await expect(rowNamed(bob, 'plan.txt')).toContainText('16 B')
    expect((await share.alice.children(share.box.id)).map((n) => n.name)).toEqual(['plan.txt'])
    await bob.context().close()
  } finally {
    await share.done()
  }
})

test('WM-FIL-035: leaving the page while a file goes up asks first; the tray stays on other screens and the file arrives', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'throttling uses the Chrome DevTools protocol')
  const a = await api()
  const box = await sandbox(a, 'leave')
  await openFiles(page, browserName, box.hash)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: 300_000,
  })
  await pick(page, { name: 'leaving.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(1_500_000, 5) })
  await expect(tray(page).getByRole('progressbar', { name: 'leaving.bin' })).toBeVisible()
  // other apps of the same page: the tray stays
  await page.getByRole('tab', { name: 'Mail' }).click()
  await expect(page).toHaveURL(/#\/(mailbox\/[^/]+)?$/)
  await expect(tray(page)).toBeVisible()
  await expect(tray(page).getByRole('progressbar', { name: 'leaving.bin' })).toBeVisible()
  // leaving the page asks; staying keeps this very page
  await page.evaluate(() => {
    ;(window as unknown as { stayed: boolean }).stayed = true
  })
  const kinds: string[] = []
  page.once('dialog', async (dialog) => {
    kinds.push(dialog.type())
    await dialog.dismiss()
  })
  await page.close({ runBeforeUnload: true })
  await expect.poll(() => kinds).toEqual(['beforeunload'])
  expect(page.isClosed()).toBe(false)
  expect(await page.evaluate(() => (window as unknown as { stayed?: boolean }).stayed)).toBe(true)
  await expect(tray(page).getByRole('progressbar', { name: 'leaving.bin' })).toBeVisible()
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await expect(tray(page)).toContainText('Uploaded 1 file', { timeout: 30_000 })
  expect(await a.find(box.id, 'leaving.bin')).toBeTruthy()
  // nothing is on its way now: the page leaves without a question
  let asked = false
  page.on('dialog', async (dialog) => {
    asked = true
    await dialog.dismiss()
  })
  const closed = page.waitForEvent('close')
  await page.close({ runBeforeUnload: true })
  await closed
  expect(page.isClosed()).toBe(true)
  expect(asked).toBe(false)
})

test('WM-FIL-038: dropping a folder says folders cannot be uploaded yet; the files in the same drop still go up', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'drag events are synthesised in Chromium only')
  const a = await api()
  const box = await sandbox(a, 'folderdrop')
  await openFiles(page, browserName, box.hash)
  const transfer = await page.evaluateHandle(() => {
    // a browser tells a dropped folder by its entry; Chromium's synthetic DataTransfer has no real folders
    DataTransferItem.prototype.webkitGetAsEntry = function (this: DataTransferItem) {
      return { isDirectory: this.getAsFile()?.name === 'a-folder' } as FileSystemEntry
    }
    const dt = new DataTransfer()
    dt.items.add(new File([''], 'a-folder'))
    dt.items.add(new File(['kept'], 'kept.txt', { type: 'text/plain' }))
    return dt
  })
  const list = page.locator('.files-list')
  await list.dispatchEvent('dragenter', { dataTransfer: transfer })
  await list.dispatchEvent('drop', { dataTransfer: transfer })
  await expect(page.locator('.toast.error')).toContainText(
    'Folders cannot be uploaded yet. Upload their files instead.',
  )
  await expect(rowNamed(page, 'kept.txt')).toBeVisible()
  await expect(rowNamed(page, 'a-folder')).toHaveCount(0)
  expect(await a.find(box.id, 'a-folder')).toBeUndefined()
  expect(await a.find(box.id, 'kept.txt')).toBeTruthy()
})

test('WM-FIL-039: with little storage left, a batch where some files do not fit asks first, and Upload what fits sends only those', async ({
  page,
  browserName,
}) => {
  const user = await smallUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'quota')
  // 2 MiB of storage: 1.5 MiB is used, 0.5 MiB is free
  await a.put(box.id, 'filler.bin', Api.bytes(1_572_864))
  await openFiles(page, browserName, box.hash, user)
  const requests = uploadRequests(page)
  await expect(page.locator('.quota [role=meter]')).toBeAttached()
  await pick(
    page,
    { name: 'small-1.txt', buffer: Buffer.alloc(100_000, 1) },
    { name: 'huge.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(900_000, 2) },
    { name: 'small-2.txt', buffer: Buffer.alloc(100_000, 3) },
  )
  const dialog = page.getByRole('dialog', { name: 'Not enough storage' })
  await expect(dialog).toContainText('1 file needs more space than is left (')
  expect(requests).toEqual([])
  await dialog.getByRole('button', { name: 'Upload what fits (2)' }).click()
  await expect(rowNamed(page, 'small-2.txt')).toBeVisible()
  await expect(rowNamed(page, 'small-1.txt')).toBeVisible()
  await expect(rowNamed(page, 'huge.bin')).toHaveCount(0)
  expect(requests).toHaveLength(2)
  expect((await a.children(box.id)).map((n) => n.name).sort()).toEqual(['filler.bin', 'small-1.txt', 'small-2.txt'])
})
