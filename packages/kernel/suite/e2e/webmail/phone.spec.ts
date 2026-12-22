import { expect, type Locator, type Page, test } from '@playwright/test'
import { fitsPhone } from './phone.ts'
import { login, reset, rows } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const topBar = (page: Page) => page.getByRole('banner')

test('the viewport is the device width, reaches into the safe areas and still lets the user zoom', async ({ page }) => {
  await page.goto('/webmail/')
  const viewport = await page.locator('meta[name=viewport]').getAttribute('content')
  expect(viewport).toContain('width=device-width')
  expect(viewport).toContain('viewport-fit=cover')
  expect(viewport).not.toMatch(/maximum-scale|user-scalable/)
})

test('list: a top bar with folders, search and compose; rows fit the width', async ({ page, request }, info) => {
  await request.post('/__test/deliver', { data: { subject: `A long subject ${'word '.repeat(30)}` } })
  await login(page)
  const bar = topBar(page)
  const row = rows(page).first()
  await fitsPhone(page, info, 'list', [
    bar.getByRole('button', { name: 'Folders' }),
    bar.getByRole('searchbox', { name: 'Search mail' }),
    bar.getByRole('button', { name: 'Compose' }),
    bar.getByRole('button', { name: /^Account / }),
    page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Archive' }),
    page.getByRole('tab', { name: 'All' }),
    row.getByRole('button', { name: 'Select' }),
  ])
  await expect(page.locator('.count-pill')).toBeInViewport({ ratio: 1 })
  const width = page.viewportSize()?.width ?? 0
  for (const part of ['.from', 'time', '.subject']) {
    const box = await row.locator(part).boundingBox()
    expect(box?.x).toBeGreaterThanOrEqual(0)
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width)
  }
  const subject = await row.locator('.subject').evaluate((e) => ({
    cut: e.scrollWidth > e.clientWidth,
    overflow: getComputedStyle(e).textOverflow,
  }))
  expect(subject).toEqual({ cut: true, overflow: 'ellipsis' })
  await bar.getByRole('button', { name: 'Compose' }).click()
  await expect(page.getByRole('region', { name: 'Compose' })).toBeVisible()
})

test('folders: a drawer over the list that closes on a pick', async ({ page }, info) => {
  await login(page)
  const drawer = page.getByRole('navigation', { name: 'Folders' })
  await expect(drawer).not.toBeInViewport()
  await topBar(page).getByRole('button', { name: 'Folders' }).click()
  await fitsPhone(page, info, 'folders', [
    drawer.getByRole('button', { name: 'Compose' }),
    drawer.locator('[data-role=inbox] .folder-link'),
    drawer.locator('[data-role=archive] .folder-link'),
  ])
  await drawer.locator('[data-role=archive] .folder-link').click()
  await expect(drawer).not.toBeInViewport()
})

test('reader: full screen with Back; a long subject wraps', async ({ page, request }, info) => {
  await request.post('/__test/deliver', { data: { subject: `Unbroken ${'x'.repeat(120)}` } })
  await login(page)
  await rows(page).first().click()
  const bar = page.getByRole('toolbar', { name: 'Conversation actions' })
  await expect(page.locator('.thread-subject')).toBeVisible()
  await expect(topBar(page)).toBeHidden()
  await fitsPhone(page, info, 'reader', [
    bar.getByRole('button', { name: 'Back' }),
    bar.getByRole('button', { name: 'Archive' }),
    bar.getByRole('button', { name: 'Next conversation' }),
    page.locator('.reply-bar').getByRole('button', { name: 'Reply', exact: true }),
  ])
  await expect(page.locator('.thread-subject')).toBeInViewport({ ratio: 1 })
  await bar.getByRole('button', { name: 'Back' }).click()
  await expect(topBar(page)).toBeVisible()
  await expect(rows(page).first()).toBeInViewport()
})

test('compose: full screen with Close first; fields big enough not to zoom', async ({ page }, info) => {
  await login(page)
  await topBar(page).getByRole('button', { name: 'Compose' }).click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(topBar(page)).toBeHidden()
  await fitsPhone(page, info, 'compose', [
    compose.getByRole('button', { name: 'Close' }),
    compose.getByRole('combobox', { name: 'To' }),
    compose.getByRole('textbox', { name: 'Subject' }),
    compose.getByRole('button', { name: 'Send', exact: true }),
    compose.getByRole('button', { name: 'Attach' }),
  ])
  const close = await compose.getByRole('button', { name: 'Close' }).boundingBox()
  expect(close?.x).toBeLessThan(100)
  await compose.getByRole('button', { name: 'Close' }).click()
  await expect(rows(page).first()).toBeInViewport()
})

test('settings: every tab on screen, the form fits', async ({ page }, info) => {
  await login(page)
  await page.goto('/webmail/#/settings')
  const tabs = page.locator('.settings-tabs')
  await fitsPhone(page, info, 'settings', [
    topBar(page).getByRole('button', { name: 'Folders' }),
    tabs.getByRole('button', { name: 'Identities & signatures' }),
    tabs.getByRole('button', { name: 'Filters' }),
    tabs.getByRole('button', { name: 'Back to mail' }),
    page.getByRole('button', { name: 'Save' }),
  ])
})

/**
 * A one-finger swipe by (dx, dy) from `at`, on the element there (in the message body's frame with `frame`), after
 * resting `hold` ms. WebKit on macOS cannot construct a Touch: plain events carry the touch lists instead.
 */
async function swipe(page: Page, dx: number, dy: number, at: { x: number; y: number; frame?: boolean }, hold = 0) {
  await page.evaluate(
    async ({ dx, dy, at, hold }) => {
      const frame = at.frame ? document.querySelector<HTMLIFrameElement>('iframe[title="Message body"]') : null
      const doc = frame?.contentDocument ?? document
      const box = frame?.getBoundingClientRect() ?? { left: 0, top: 0 }
      const target = doc.elementFromPoint(at.x - box.left, at.y - box.top) ?? doc.body
      const fire = (type: string, x: number, y: number, down: boolean) => {
        const touch = { identifier: 1, target, clientX: x - box.left, clientY: y - box.top }
        const e = new Event(type, { bubbles: true, cancelable: true })
        Object.defineProperties(e, {
          touches: { value: down ? [touch] : [] },
          changedTouches: { value: [touch] },
        })
        target.dispatchEvent(e)
      }
      fire('touchstart', at.x, at.y, true)
      await new Promise((resolve) => setTimeout(resolve, hold))
      fire('touchmove', at.x + dx, at.y + dy, true)
      fire('touchend', at.x + dx, at.y + dy, false)
    },
    { dx, dy, at, hold },
  )
}

async function longPress(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox()
  await swipe(page, 0, 0, { x: (box?.x ?? 0) + (box?.width ?? 0) / 2, y: (box?.y ?? 0) + (box?.height ?? 0) / 2 }, 600)
}

test('list: a long press starts selecting, a tap toggles, a second long press selects the range; Clear stops', async ({
  page,
}, info) => {
  await login(page)
  const count = page.locator('.sel-count')
  const subjects = await rows(page).locator('.subject').allTextContents()
  const picked = () => page.locator('.row.selected .subject').allTextContents()
  await longPress(page, rows(page).nth(1))
  await expect(count).toHaveText('1 selected')
  await rows(page).nth(3).tap()
  await rows(page).nth(1).tap()
  await rows(page).nth(1).tap()
  await expect(count).toHaveText('2 selected')
  await expect(page.locator('.thread-subject')).toBeHidden()
  await longPress(page, rows(page).nth(5))
  await expect(count).toHaveText('5 selected')
  expect(await picked()).toEqual(subjects.slice(1, 6))
  const bar = page.getByRole('toolbar', { name: 'Actions' })
  await fitsPhone(page, info, 'selecting', [
    bar.getByRole('button', { name: 'Archive' }),
    bar.getByRole('button', { name: 'Delete' }),
    bar.getByRole('button', { name: 'Move to' }),
    bar.getByRole('button', { name: /^Mark (read|unread)$/ }),
    bar.getByRole('button', { name: 'More actions' }),
    bar.getByRole('button', { name: 'Clear' }),
  ])
  const middles = await bar.locator('.tool:visible, .link, .sel-count').evaluateAll((els) =>
    els.map((e) => {
      const r = e.getBoundingClientRect()
      return Math.round(r.top + r.height / 2)
    }),
  )
  expect(new Set(middles).size, 'the selection toolbar is one row').toBe(1)
  await expect(count).toHaveJSProperty('scrollWidth', await count.evaluate((e) => e.clientWidth))
  await expect(bar.getByRole('button', { name: 'Spam' })).toBeHidden()
  await bar.getByRole('button', { name: 'More actions' }).tap()
  const menu = page.getByRole('menu', { name: 'More actions' })
  for (const name of ['Spam', 'Flag', 'Mark all as read'])
    await expect(menu.getByRole('menuitem', { name, exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await bar.getByRole('button', { name: 'Archive' }).tap()
  await expect(page.getByRole('status')).toContainText('Archived 5 conversations')
  await expect(count).toBeHidden()
  await longPress(page, rows(page).nth(0))
  await expect(count).toHaveText('1 selected')
  await bar.getByRole('button', { name: 'Clear' }).tap()
  await expect(count).toBeHidden()
  await rows(page).nth(1).tap()
  await expect(page.locator('.thread-subject')).toBeVisible()
})

test('reader: a right swipe opens the folders, also from the left edge of an HTML body, unless it scrolls a wide message back or selects text', async ({
  page,
  request,
  browserName,
}) => {
  await request.post('/__test/deliver', {
    data: {
      subject: 'Quarterly newsletter',
      from: 'Northwind Traders',
      html: `<html><body><table width="1200"><tr><td>${'Wide newsletter content. '.repeat(60)}</td></tr></table></body></html>`,
    },
  })
  await login(page)
  await rows(page).filter({ hasText: 'Quarterly newsletter' }).click()
  const drawer = page.getByRole('navigation', { name: 'Folders' })
  const frame = page.locator('iframe[title="Message body"]')
  await expect(frame).toBeVisible()
  await expect(drawer).not.toBeInViewport()
  const subject = await page.locator('.thread-subject').boundingBox()
  const onSubject = { x: 30, y: (subject?.y ?? 0) + 10 }
  const closeDrawer = async () => {
    await page.getByRole('button', { name: 'Close folders' }).dispatchEvent('click')
    await expect(drawer).not.toBeInViewport()
  }

  // too short, too steep, or leftwards: nothing
  await swipe(page, 50, 0, onSubject)
  await swipe(page, 120, 80, onSubject)
  await swipe(page, -120, 0, onSubject)
  await expect(drawer).not.toBeInViewport()

  // text selected: the swipe moves the selection
  await page.evaluate(() =>
    document.getSelection()?.selectAllChildren(document.querySelector('.thread-subject') as Node),
  )
  await swipe(page, 120, 0, onSubject)
  await expect(drawer).not.toBeInViewport()
  await page.evaluate(() => document.getSelection()?.removeAllRanges())

  await swipe(page, 120, -10, onSubject)
  await expect(drawer).toBeInViewport()
  await closeDrawer()

  // over the HTML body, from the strip on its left edge; a touch beside the strip still reaches the message
  const body = await frame.boundingBox()
  const edge = await page.locator('.html-body').boundingBox()
  const y = (body?.y ?? 0) + 20
  const hit = (x: number) => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, { x, y })
  expect(await hit((body?.x ?? 0) + 30)).toBe('IFRAME')
  await swipe(page, 120, 0, { x: (edge?.x ?? 0) + 4, y })
  await expect(drawer).toBeInViewport()
  await closeDrawer()

  // inside the frame: WebKit runs no listener of the page in a frame without scripts
  if (browserName === 'webkit') return
  const inFrame = { x: 40, y, frame: true }
  const scrollFrame = (left: number) =>
    frame.evaluate((f: HTMLIFrameElement, left) => {
      ;(f.contentDocument?.scrollingElement as Element).scrollLeft = left
    }, left)
  // the wide message scrolled sideways: the swipe scrolls it back
  await scrollFrame(300)
  await swipe(page, 120, 0, inFrame)
  await expect(drawer).not.toBeInViewport()
  await scrollFrame(0)
  await swipe(page, 120, 10, inFrame)
  await expect(drawer).toBeInViewport()
})

test('compose: a right swipe leaves the folders shut', async ({ page }) => {
  await login(page)
  await topBar(page).getByRole('button', { name: 'Compose' }).click()
  await expect(page.getByRole('region', { name: 'Compose' })).toBeVisible()
  await swipe(page, 150, 0, { x: 30, y: 300 })
  await expect(page.getByRole('navigation', { name: 'Folders' })).not.toBeInViewport()
})

const pendingSend = (page: Page) => page.locator('.pending-send')

async function writeAndSend(page: Page, subject: string): Promise<Locator> {
  const compose = page.getByRole('region', { name: 'Compose' })
  // the pane focuses To once it is up: a fill before that would be stolen from the field it is in
  await expect(compose.getByRole('combobox', { name: 'To' })).toBeFocused()
  await compose.locator('input[name=to]').fill('Bob <bob@example.net>')
  await compose.locator('input[name=subject]').fill(subject)
  await compose.getByLabel('Message').fill('Sent from a phone.')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(compose).toHaveCount(0)
  return compose
}

test('send: back on the list at once; the toast sits below the list, whole, with a tappable Undo', async ({
  page,
}, info) => {
  await login(page)
  await topBar(page).getByRole('button', { name: 'Compose' }).click()
  await writeAndSend(page, 'From my phone')
  await expect(topBar(page)).toBeVisible()
  await expect(rows(page).first()).toBeInViewport()
  const toast = pendingSend(page)
  await expect(toast).toContainText(/Sending in \d+s/)
  const [t, list, viewport] = [
    await toast.boundingBox(),
    await page.locator('.list-col').boundingBox(),
    page.viewportSize(),
  ]
  expect(t && list && viewport).toBeTruthy()
  expect((list?.y ?? 0) + (list?.height ?? 0)).toBeLessThanOrEqual((t?.y ?? 0) + 0.5)
  expect((t?.y ?? 0) + (t?.height ?? 0)).toBeLessThanOrEqual(viewport?.height ?? 0)
  await fitsPhone(page, info, 'pending-send', [toast.getByRole('button', { name: 'Undo' })])
  await rows(page).first().click()
  await expect(page.locator('.thread-subject')).toBeVisible()
})

test('send from a conversation: the reply bar stays clear of the toast', async ({ page }) => {
  await login(page)
  await rows(page).first().click()
  await page.locator('.reply-bar').getByRole('button', { name: 'Reply', exact: true }).click()
  await page.getByRole('region', { name: 'Compose' }).getByLabel('Message').fill('Thanks.')
  await page.getByRole('region', { name: 'Compose' }).getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  const bar = page.locator('.reply-bar')
  await bar.scrollIntoViewIfNeeded()
  const [b, t] = [await bar.boundingBox(), await pendingSend(page).boundingBox()]
  expect((b?.y ?? 0) + (b?.height ?? 0)).toBeLessThanOrEqual((t?.y ?? 0) + 0.5)
})

test('undo reopens compose full screen with the draft', async ({ page }) => {
  await login(page)
  await topBar(page).getByRole('button', { name: 'Compose' }).click()
  const compose = await writeAndSend(page, 'Think again')
  await pendingSend(page).getByRole('button', { name: 'Undo' }).click()
  await expect(compose.locator('input[name=subject]')).toHaveValue('Think again')
  await expect(compose.getByLabel('Message')).toHaveValue('Sent from a phone.')
  await expect(compose.getByLabel('Message')).toBeFocused()
  await expect(topBar(page)).toBeHidden()
  await expect(pendingSend(page)).toHaveCount(0)
})
