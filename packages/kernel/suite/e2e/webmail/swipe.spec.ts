import { expect, type Page, test } from '@playwright/test'
import { login as signIn, rows } from './support.ts'
import { Finger } from './touch.ts'

/** WebKit sometimes types the password into the email field of the sign-in form: once in about thirty sign-ins. */
async function login(page: Page): Promise<void> {
  await signIn(page).catch(() => signIn(page))
}

test.beforeEach(async ({ request }) => {
  const r = await request.post('/__test/reset', { data: { count: 60 } })
  expect(r.ok()).toBe(true)
})

const topBar = (page: Page) => page.getByRole('banner')
const drawer = (page: Page) => page.getByRole('navigation', { name: 'Folders' })
const app = (page: Page) => page.locator('.app')
const subject = (page: Page) => page.locator('.thread-subject')

/** Two frames, so the page has painted what the last touch event asked for. */
const painted = (page: Page) =>
  page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))

const drawerShift = (page: Page) =>
  page.locator('.sidebar').evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m41)
const readerShift = (page: Page) =>
  page.locator('.app > .reader-col').evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m41)

async function openMessage(page: Page): Promise<void> {
  await rows(page).first().click()
  await expect(subject(page)).toBeVisible()
}

async function expectList(page: Page): Promise<void> {
  await expect(topBar(page)).toBeVisible()
  await expect(subject(page)).toBeHidden()
  await expect(page.locator('.app')).not.toHaveClass(/has-open/)
}

async function expectDrawerOpen(page: Page): Promise<void> {
  await expect(app(page)).toHaveClass(/nav-open/)
  await expect(drawer(page)).toBeInViewport({ ratio: 1 })
  await expect(app(page)).not.toHaveClass(/nav-drag/)
}

/** A committed swipe finishes within its animation: what must not happen has had time to. */
const quiet = (page: Page) => page.waitForTimeout(350)

async function expectDrawerShut(page: Page): Promise<void> {
  await quiet(page)
  await expect(app(page)).not.toHaveClass(/nav-open/)
  await expect(app(page)).not.toHaveClass(/nav-drag/)
  await expect(drawer(page)).not.toBeInViewport()
}

const hash = (page: Page) => page.evaluate(() => location.hash)

test.describe('swipe navigation', () => {
  test('a message: a right swipe goes back to the list', async ({ page, browserName }) => {
    await login(page)
    await openMessage(page)
    const before = await hash(page)
    expect(before).toContain('/thread/')
    const y = ((await subject(page).boundingBox())?.y ?? 100) + 10
    await Finger.swipe(page, browserName, { x: 60, y }, 180, 6)
    await expectList(page)
    expect(await hash(page)).not.toContain('/thread/')
    await expectDrawerShut(page)
  })

  test('the list: a right swipe from anywhere on the screen opens the folders', async ({ page, browserName }) => {
    await login(page)
    for (const x of [20, 100, 180]) {
      await Finger.swipe(page, browserName, { x, y: 420 }, 130, 4)
      await expectDrawerOpen(page)
      await page.getByRole('button', { name: 'Close folders' }).dispatchEvent('click')
      await expectDrawerShut(page)
    }
    expect(await hash(page)).not.toContain('/thread/')
  })

  test('the open folders: a left swipe closes them; so do the scrim, Escape and Back', async ({
    page,
    browserName,
  }) => {
    await login(page)
    const open = () => Finger.swipe(page, browserName, { x: 30, y: 420 }, 150, 0)
    await open()
    await expectDrawerOpen(page)
    await Finger.swipe(page, browserName, { x: 300, y: 420 }, -150, 3)
    await expectDrawerShut(page)
    await expectList(page)

    await open()
    await expectDrawerOpen(page)
    await page.getByRole('button', { name: 'Close folders' }).dispatchEvent('click')
    await expectDrawerShut(page)

    await open()
    await expectDrawerOpen(page)
    await page.keyboard.press('Escape')
    await expectDrawerShut(page)

    await open()
    await expectDrawerOpen(page)
    await page.goBack()
    await expectDrawerShut(page)
    await expectList(page)
  })

  test('the folders follow the finger, and the scrim fades with them', async ({ page, browserName }) => {
    await login(page)
    const finger = await Finger.down(page, browserName, { x: 40, y: 420 })
    const seen: number[] = []
    for (const step of [40, 40, 40]) {
      await finger.drag(step, 2, 60, 3)
      await painted(page)
      seen.push(await drawerShift(page))
    }
    await expect(app(page)).toHaveClass(/nav-drag/)
    expect(seen[0]).toBeLessThan(seen[1] as number)
    expect(seen[1]).toBeLessThan(seen[2] as number)
    expect(seen[2]).toBeLessThan(0)
    const scrim = await page.locator('.scrim').evaluate((el) => Number(getComputedStyle(el).opacity))
    expect(scrim).toBeGreaterThan(0)
    expect(scrim).toBeLessThan(1)
    await finger.drag(60, 0, 40, 2)
    await finger.up()
    await expectDrawerOpen(page)
    await expect.poll(() => drawerShift(page)).toBe(0)
    await expect(page.locator('.scrim')).toHaveCSS('opacity', '1')
  })

  test('the message follows the finger back', async ({ page, browserName }) => {
    await login(page)
    await openMessage(page)
    const finger = await Finger.down(page, browserName, { x: 40, y: 400 })
    await finger.drag(60, 0, 60, 4)
    await painted(page)
    const a = await readerShift(page)
    await finger.drag(80, 0, 60, 4)
    await painted(page)
    const b = await readerShift(page)
    expect(a).toBeGreaterThan(20)
    expect(b).toBeGreaterThan(a + 20)
    await finger.drag(40, 0, 40, 3)
    await finger.up()
    await expectList(page)
    await expect(page.locator('.app > .reader-col')).toHaveCSS('transform', 'none')
  })

  test('a release half way snaps back to where the gesture began', async ({ page, browserName }) => {
    await login(page)
    await Finger.swipe(page, browserName, { x: 40, y: 420 }, 70, 0, 900, 14)
    await expectDrawerShut(page)
    await expectList(page)

    await openMessage(page)
    await Finger.swipe(page, browserName, { x: 40, y: 420 }, 60, 0, 900, 14)
    await quiet(page)
    await expect(subject(page)).toBeVisible()
    await expect(page.locator('.app > .reader-col')).toHaveCSS('transform', 'none')
    await expect(page.locator('.app > .reader-col')).toHaveCSS('opacity', '1')

    await page.getByRole('toolbar', { name: 'Conversation actions' }).getByRole('button', { name: 'Back' }).click()
    await expectList(page)
    await Finger.swipe(page, browserName, { x: 40, y: 420 }, 150, 0)
    await expectDrawerOpen(page)
    await Finger.swipe(page, browserName, { x: 300, y: 420 }, -60, 0, 900, 14)
    await expectDrawerOpen(page)
  })

  test('the browser leaves sideways pans to the page: the pointer stream is never cancelled', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'real touches only drive Chromium: WebKit gets synthetic events')
    await login(page)
    await page.evaluate(() => {
      const w = window as unknown as { cancelled: number }
      w.cancelled = 0
      document.addEventListener('pointercancel', () => w.cancelled++, { passive: true })
    })
    await Finger.swipe(page, browserName, { x: 100, y: 500 }, 40, 3, 120, 8)
    await Finger.swipe(page, browserName, { x: 100, y: 500 }, 180, 4, 200, 12)
    expect(await page.evaluate(() => (window as unknown as { cancelled: number }).cancelled)).toBe(0)
  })

  test('a short quick flick is enough', async ({ page, browserName }) => {
    await login(page)
    await Finger.swipe(page, browserName, { x: 120, y: 420 }, 70, 3, 70, 6)
    await expectDrawerOpen(page)
  })

  test('a cancelled touch, a second finger and a hidden page all snap to a settled state', async ({
    page,
    browserName,
  }) => {
    await login(page)
    const finger = await Finger.down(page, browserName, { x: 40, y: 420 })
    await finger.drag(100, 0, 80, 4)
    await expect(app(page)).toHaveClass(/nav-drag/)
    await finger.cancel()
    await expectDrawerShut(page)

    const pinch = await Finger.down(page, browserName, { x: 40, y: 420 })
    await pinch.drag(60, 0, 60, 3)
    await pinch.secondDown({ x: 200, y: 420 })
    await expectDrawerShut(page)
    await pinch.drag(120, 0, 60, 3)
    await pinch.up()
    await expectDrawerShut(page)

    const hidden = await Finger.down(page, browserName, { x: 40, y: 420 })
    await hidden.drag(100, 0, 80, 4)
    await expect(app(page)).toHaveClass(/nav-drag/)
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await expectDrawerShut(page)
    await hidden.up()
    await expectDrawerShut(page)
  })

  test('scrolling never navigates: a diagonal drift in the list or in a long message', async ({
    page,
    request,
    browserName,
  }) => {
    await request.post('/__test/deliver', {
      data: { subject: 'Long one', html: `<html><body>${'<p>A line of text.</p>'.repeat(400)}</body></html>` },
    })
    await login(page)
    const list = page.locator('.list')
    await Finger.swipe(page, browserName, { x: 150, y: 600 }, 50, -300, 300, 14)
    await expectDrawerShut(page)
    if (browserName === 'chromium') expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(100)

    await rows(page).filter({ hasText: 'Long one' }).first().click()
    await expect(subject(page)).toBeVisible()
    const pane = page.locator('.app > .reader-col')
    await Finger.swipe(page, browserName, { x: 100, y: 700 }, 90, -400, 300, 14)
    await quiet(page)
    await expect(subject(page)).toBeVisible()
    if (browserName === 'chromium') expect(await pane.evaluate((el) => el.scrollTop)).toBeGreaterThan(100)
    await Finger.swipe(page, browserName, { x: 250, y: 200 }, -60, 300, 300, 14)
    await quiet(page)
    await expect(subject(page)).toBeVisible()
    await expectDrawerShut(page)
  })

  test('a left swipe on the list does nothing; compose ignores swipes and keeps its text', async ({
    page,
    browserName,
  }) => {
    await login(page)
    await Finger.swipe(page, browserName, { x: 300, y: 420 }, -200, 0)
    await expectDrawerShut(page)
    await expectList(page)
    await topBar(page).getByRole('button', { name: 'Compose' }).click()
    const compose = page.getByRole('region', { name: 'Compose' })
    await expect(compose).toBeVisible()
    await Finger.swipe(page, browserName, { x: 30, y: 300 }, 200, 0)
    await Finger.swipe(page, browserName, { x: 300, y: 300 }, -200, 0)
    await expectDrawerShut(page)
    await expect(compose).toBeVisible()
  })

  test('a swipe that starts in a text field is the field’s', async ({ page, browserName }) => {
    await login(page)
    const search = topBar(page).getByRole('searchbox', { name: 'Search mail' })
    const box = await search.boundingBox()
    await Finger.swipe(page, browserName, { x: (box?.x ?? 0) + 20, y: (box?.y ?? 0) + 10 }, 150, 0)
    await expectDrawerShut(page)
  })

  test('a swipe over selected text moves the selection: it navigates nowhere', async ({ page, browserName }) => {
    await login(page)
    await openMessage(page)
    await page.evaluate(() =>
      document.getSelection()?.selectAllChildren(document.querySelector('.thread-subject') as Node),
    )
    const y = ((await subject(page).boundingBox())?.y ?? 100) + 10
    await Finger.swipe(page, browserName, { x: 60, y }, 180, 4)
    await quiet(page)
    await expect(subject(page)).toBeVisible()
    await page.evaluate(() => document.getSelection()?.removeAllRanges())
    await Finger.swipe(page, browserName, { x: 60, y }, 180, 4)
    await expectList(page)
  })

  test('the drawer owns a history entry: Back closes it; a folder picked from it replaces it', async ({
    page,
    browserName,
  }) => {
    await login(page)
    const start = await hash(page)
    await Finger.swipe(page, browserName, { x: 30, y: 420 }, 150, 0)
    await expectDrawerOpen(page)
    await drawer(page).locator('[data-role=archive] .folder-link').click()
    await expectDrawerShut(page)
    const archive = await hash(page)
    expect(archive).not.toBe(start)
    await page.goBack()
    await expect.poll(() => hash(page)).toBe(start)
    await expectDrawerShut(page)

    // the burger and the scrim leave nothing behind either
    await topBar(page).getByRole('button', { name: 'Folders' }).click()
    await expectDrawerOpen(page)
    await page.getByRole('button', { name: 'Close folders' }).dispatchEvent('click')
    await expectDrawerShut(page)
    expect(await page.evaluate(() => history.state?.drawer ?? false)).toBe(false)
  })

  test('with the debug key set, each gesture end says what it did', async ({ page, browserName }) => {
    await login(page)
    await page.evaluate(() => localStorage.setItem('haraka:swipe-debug', '1'))
    const line = page.locator('.swipe-debug')
    await Finger.swipe(page, browserName, { x: 150, y: 600 }, 5, -300, 200, 10)
    await expect(line).toHaveText('swipe ignored: vertical scroll')
    await Finger.swipe(page, browserName, { x: 30, y: 420 }, 150, 0)
    await expect(line).toHaveText(/^swipe right: open folders, dx=\d+ v=\d\.\d$/)
  })

  test('reduced motion: the screens reach their state at once', async ({ page, browserName }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await login(page)
    await Finger.swipe(page, browserName, { x: 30, y: 420 }, 150, 0)
    await painted(page)
    expect(await drawerShift(page)).toBe(0)
    await Finger.swipe(page, browserName, { x: 300, y: 420 }, -150, 0)
    await painted(page)
    expect(await drawerShift(page)).toBeLessThan(-200)
  })
})

test.describe('swipe navigation over an HTML message', () => {
  const wide = `<html><body><table width="1200"><tr><td>${'Wide newsletter content. '.repeat(60)}</td></tr></table></body></html>`

  test('the strip over the left edge of the body swipes back; a touch beside it reaches the message', async ({
    page,
    request,
    browserName,
  }) => {
    await request.post('/__test/deliver', { data: { subject: 'Quarterly newsletter', html: wide } })
    await login(page)
    await rows(page).filter({ hasText: 'Quarterly newsletter' }).click()
    const frame = page.locator('iframe[title="Message body"]')
    await expect(frame).toBeVisible()
    const body = await frame.boundingBox()
    const y = (body?.y ?? 0) + 20
    const x = body?.x ?? 0
    const hit = (at: number) => page.evaluate(({ at, y }) => document.elementFromPoint(at, y)?.tagName, { at, y })
    expect(await hit(x + 20)).toBe('DIV')
    expect(await hit(x + 60)).toBe('IFRAME')
    await Finger.swipe(page, browserName, { x: x + 20, y }, 180, 5)
    await expectList(page)
  })

  test('a wide message scrolls sideways under the finger instead of navigating', async ({
    page,
    request,
    browserName,
  }) => {
    await request.post('/__test/deliver', { data: { subject: 'Quarterly newsletter', html: wide } })
    await login(page)
    await rows(page).filter({ hasText: 'Quarterly newsletter' }).click()
    const frame = page.locator('iframe[title="Message body"]')
    await expect(frame).toBeVisible()
    const body = await frame.boundingBox()
    const at = { x: (body?.x ?? 0) + 200, y: (body?.y ?? 0) + 20, frame: true }
    const scrollLeft = () =>
      frame.evaluate((f: HTMLIFrameElement) => f.contentDocument?.scrollingElement?.scrollLeft ?? 0)

    // content that runs on to the right: a swipe to the left scrolls it
    await Finger.swipe(page, browserName, at, -150, 4)
    await quiet(page)
    await expect(subject(page)).toBeVisible()
    if (browserName === 'chromium') expect(await scrollLeft()).toBeGreaterThan(50)
    else
      await frame.evaluate((f: HTMLIFrameElement) => {
        ;(f.contentDocument?.scrollingElement as Element).scrollLeft = 300
      })

    // scrolled sideways: a swipe to the right scrolls it back
    const scrolled = await scrollLeft()
    await Finger.swipe(page, browserName, { ...at, x: at.x - 100 }, 160, 4)
    await quiet(page)
    await expect(subject(page)).toBeVisible()
    if (browserName === 'chromium') expect(await scrollLeft()).toBeLessThan(scrolled)
    else expect(scrolled).toBe(300)

    // back at the left edge, nothing left to scroll that way: the swipe is the app's, where this browser runs its listener in the frame
    if (browserName !== 'chromium') return
    await frame.evaluate((f: HTMLIFrameElement) => {
      ;(f.contentDocument?.scrollingElement as Element).scrollLeft = 0
    })
    await Finger.swipe(page, browserName, at, 180, 4)
    await expectList(page)
  })
})
