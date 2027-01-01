import { expect, type Locator, type Page, test } from '@playwright/test'
import { Api, ALICE, openFiles, rowNamed, sandbox, smallUser } from '../files-support.ts'
import { fitsPhone } from '../phone.ts'
import { Finger } from '../touch.ts'

test.use({ serviceWorkers: 'block' })

const folders = (page: Page) => page.getByRole('banner').getByRole('button', { name: 'Folders' })

/**
 * A touch as the page's handlers read it (`touches`, `changedTouches`, `target`): WebKit builds a Touch only from a
 * real device, so the events are plain events with those members.
 */
function touch(type: string, el: Element, points: { x: number; y: number }[], ended = false): void {
  const list = points.map((p) => ({ identifier: 1, target: el, clientX: p.x, clientY: p.y }))
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(ev, {
    touches: { value: ended ? [] : list },
    targetTouches: { value: ended ? [] : list },
    changedTouches: { value: list },
  })
  el.dispatchEvent(ev)
}

/** A finger held on `target` long enough to be a long press. */
async function longPress(target: Locator): Promise<void> {
  await target.evaluate(async (el, touchFn) => {
    const send = new Function(`return ${touchFn}`)() as typeof touch
    const r = el.getBoundingClientRect()
    const at = [{ x: r.left + 80, y: r.top + r.height / 2 }]
    send('touchstart', el, at)
    await new Promise((resolve) => setTimeout(resolve, 650))
    send('touchend', el, at, true)
  }, touch.toString())
}

async function seed(label: string) {
  const a = await Api.as(ALICE)
  const box = await sandbox(a, label)
  const sub = await a.mkdir(box.id, 'Invoices')
  await a.put(box.id, 'report.pdf', Api.bytes(2_201_344), 'application/pdf')
  await a.put(box.id, 'notes.txt', 'hello', 'text/plain')
  await a.put(sub, 'inner.txt', 'x')
  return { a, box, sub }
}

test('the files list fits a phone: rows, New, the crumb row with Up', async ({ page, browserName }, info) => {
  const { sub } = await seed('phone list')
  await openFiles(page, browserName, `#/files/folder/${sub}`)
  await expect(rowNamed(page, 'inner.txt')).toBeVisible()
  await fitsPhone(page, info, 'files-list', [
    folders(page),
    page.getByRole('banner').getByRole('button', { name: 'New' }),
    page.getByRole('button', { name: 'Up one folder' }),
    rowNamed(page, 'inner.txt').getByRole('button', { name: 'More actions' }),
    rowNamed(page, 'inner.txt').getByRole('button', { name: 'Select' }),
  ])
})

test('tap a folder opens it; tap a file opens the details page, whose Download works', async ({
  page,
  browserName,
}, info) => {
  const { box } = await seed('phone tap')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'Invoices').tap()
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Invoices')
  await rowNamed(page, 'inner.txt').tap()
  const details = page.locator('.files-details')
  await expect(details).toContainText('inner.txt')
  await fitsPhone(page, info, 'files-details', [
    details.getByRole('button', { name: 'Download' }),
    details.getByRole('button', { name: 'Close the details' }),
  ])
  if (browserName === 'chromium') {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      details.getByRole('button', { name: 'Download' }).tap(),
    ])
    expect(download.suggestedFilename()).toBe('inner.txt')
  }
})

test('selection mode by long press: Move, Copy and Delete fit a phone', async ({ page, browserName }, info) => {
  const { box } = await seed('phone select')
  await openFiles(page, browserName, box.hash)
  await longPress(rowNamed(page, 'notes.txt'))
  await expect(page.locator('.sel-count')).toHaveText('1 selected')
  await rowNamed(page, 'report.pdf').tap()
  await expect(page.locator('.sel-count')).toHaveText('2 selected')
  const bar = page.getByRole('toolbar', { name: 'Selection' })
  await fitsPhone(page, info, 'files-selection', [
    bar.getByRole('button', { name: 'Move' }),
    bar.getByRole('button', { name: 'Copy' }),
    bar.getByRole('button', { name: 'Delete' }),
    bar.getByRole('button', { name: 'Clear the selection' }),
  ])
})

test('the upload tray, collapsed and expanded, fits a phone; upload through the picker', async ({
  page,
  browserName,
}, info) => {
  const { a, box } = await seed('phone upload')
  await openFiles(page, browserName, box.hash)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/upload/**', async (route) => {
    await held
    // `fallback`: the sign-in helper's route adds the cookie WebKit would not send
    await route.fallback()
  })
  await page.getByRole('banner').getByRole('button', { name: 'New' }).tap()
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('menuitem', { name: 'Upload files' }).tap(),
  ])
  await chooser.setFiles([
    { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') },
    { name: 'b.txt', mimeType: 'text/plain', buffer: Buffer.from('b') },
  ])
  const tray = page.getByRole('region', { name: 'Uploads' })
  await expect(tray).toContainText('Uploading')
  await fitsPhone(page, info, 'files-tray', [
    tray.getByRole('button', { name: /^Uploading/ }),
    tray.getByRole('button', { name: /^Cancel a\.txt/ }),
  ])
  await tray.getByRole('button', { name: /^Uploading/ }).tap()
  await fitsPhone(page, info, 'files-tray-collapsed', [tray.getByRole('button', { name: /^Uploading/ })])
  release()
  await page.unroute('**/jmap/upload/**')
  await expect(rowNamed(page, 'b.txt')).toBeVisible()
  expect(await a.find(box.id, 'a.txt')).toBeTruthy()
})

test('the move dialog and the conflict dialog fit a phone', async ({ page, browserName }, info) => {
  const { a, box } = await seed('phone dialogs')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'notes.txt').getByRole('button', { name: 'More actions' }).tap()
  await page.getByRole('menuitem', { name: 'Move to…' }).tap()
  const dialog = page.getByRole('dialog', { name: 'Move item to…' })
  await expect(dialog).toBeVisible()
  await fitsPhone(page, info, 'files-move', [
    dialog.getByRole('button', { name: /^Invoices/ }),
    dialog.getByRole('button', { name: 'Cancel' }),
    dialog.getByRole('button', { name: 'New folder' }),
  ])
  await dialog.getByRole('button', { name: 'Cancel' }).tap()
  // a clash: the same name is in the folder it goes to
  await a.put((await a.find(box.id, 'Invoices')) as string, 'notes.txt', 'old')
  await rowNamed(page, 'notes.txt').getByRole('button', { name: 'More actions' }).tap()
  await page.getByRole('menuitem', { name: 'Move to…' }).tap()
  await page
    .getByRole('dialog', { name: 'Move item to…' })
    .getByRole('button', { name: /^Invoices/ })
    .tap()
  await page.getByRole('dialog', { name: 'Move item to…' }).getByRole('button', { name: 'Move here' }).tap()
  const clash = page.getByRole('dialog', { name: /already exists/ })
  await expect(clash).toBeVisible()
  await fitsPhone(page, info, 'files-conflict', [
    ...['Keep both', 'Replace', 'Skip'].map((choice) => clash.locator('label.conflict-choice', { hasText: choice })),
    clash.getByRole('button', { name: 'Continue' }),
  ])
})

test('the share dialog fits a phone', async ({ page, browserName }, info) => {
  const { sub } = await seed('phone share')
  await openFiles(page, browserName, '#/files')
  await page.goto(`/webmail/#/files/folder/${sub}`)
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
  await rowNamed(page, 'inner.txt').getByRole('button', { name: 'More actions' }).tap()
  await page.getByRole('menuitem', { name: 'Share folder…' }).tap()
  const dialog = page.getByRole('dialog', { name: /^Share folder/ })
  await expect(dialog).toBeVisible()
  await fitsPhone(page, info, 'files-share', [
    dialog.getByLabel('Find people or groups'),
    dialog.getByRole('button', { name: 'Done' }),
  ])
})

test("the drawer's places and quota fit a phone; a right swipe on the list opens it, on a file's details goes back", async ({
  page,
  browserName,
}, info) => {
  // alice has no storage limit and so no meter: this user has one
  const user = await smallUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'phone drawer')
  await a.put(box.id, 'one.txt', 'x')
  await openFiles(page, browserName, box.hash, user)
  const nav = page.getByRole('navigation', { name: 'Files' })
  await expect(nav).not.toBeInViewport()
  await Finger.swipe(page, browserName, { x: 20, y: 400 }, 180, 4)
  await expect(nav).toBeVisible()
  await expect(page.locator('.nav-open')).toHaveCount(1)
  await fitsPhone(page, info, 'files-drawer', [
    nav.getByRole('button', { name: 'New' }),
    nav.getByRole('button', { name: 'My files' }),
    nav.getByRole('button', { name: 'Shared with me' }),
    nav.getByRole('button', { name: 'Trash' }),
  ])
  await expect(nav.locator('.quota [role=meter]')).toBeVisible()
  await Finger.swipe(page, browserName, { x: 300, y: 400 }, -180, 4)
  await expect(nav).not.toBeInViewport()

  await rowNamed(page, 'one.txt').tap()
  const details = page.locator('.files-details')
  await expect(details).toContainText('one.txt')
  await Finger.swipe(page, browserName, { x: 20, y: 400 }, 180, 4)
  await expect(details).toBeHidden()
  await expect(rowNamed(page, 'one.txt')).toBeVisible()
  await expect(nav).not.toBeInViewport()
})
