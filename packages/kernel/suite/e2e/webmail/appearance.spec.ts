import { expect, type Page, test } from '@playwright/test'
import { login, reset, rows, serverState } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const SETTINGS = '/webmail/#/settings/appearance'
const html = (page: Page) => page.locator('html')
const stored = (page: Page, key: string) => page.evaluate((k) => localStorage.getItem(k), key)
const accent = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim())
const rowBox = async (page: Page) =>
  (await rows(page).first().boundingBox()) as { x: number; y: number; height: number; width: number }

/** Waits until the account holds the choices, as another device would read them. */
const accountHolds = (request: import('@playwright/test').APIRequestContext, keys: string[]) =>
  expect
    .poll(async () => Object.keys((await serverState(request)).webmailSettings.appearance).sort())
    .toEqual(keys.sort())

/** Another device of the same user: no localStorage of the first. */
async function otherDevice(browser: import('@playwright/test').Browser): Promise<Page> {
  const device = test.info().project.use
  const context = await browser.newContext({ baseURL: device.baseURL ?? undefined, locale: 'en-US' })
  const second = await context.newPage()
  await login(second)
  return second
}

test('density: Compact gives shorter rows, and the list scrolls over all of them', async ({ page, request }) => {
  await reset(request, 150)
  await login(page)
  expect((await rowBox(page)).height).toBe(64)
  const total =
    Number.parseInt(await page.locator('.spacer').evaluate((el) => (el as HTMLElement).style.height), 10) / 64
  expect(total).toBeGreaterThan(60)
  await page.goto(SETTINGS)
  await page.getByRole('radio', { name: 'Compact', exact: true }).check()
  await expect(html(page)).toHaveAttribute('data-density', 'compact')
  await page.goto('/webmail/#/')
  await expect(rows(page).first()).toBeVisible()
  expect((await rowBox(page)).height).toBe(52)
  const list = page.locator('.list')
  await expect(page.locator('.spacer')).toHaveCSS('height', `${total * 52}px`)
  // every row that exists sits one row below the last, from the first to the last of the 60
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  const tops = () =>
    page
      .locator('.row:not(.placeholder)')
      .evaluateAll((els) => els.map((el) => new DOMMatrix(getComputedStyle(el).transform).m42).sort((a, b) => a - b))
  await expect.poll(async () => (await tops()).at(-1)).toBe((total - 1) * 52)
  const shown = await tops()
  for (let i = 1; i < shown.length; i++) expect((shown[i] as number) - (shown[i - 1] as number)).toBe(52)
  expect(shown.length).toBeLessThan(40)
  // scrolling back to the top shows the first rows again, not a gap
  await list.evaluate((el) => {
    el.scrollTop = 0
  })
  await expect(page.locator('.row:not(.placeholder)').first()).toHaveCSS('transform', /matrix\(1, 0, 0, 1, 0, 0\)/)
})

test('density: a change keeps the same rows in view', async ({ page }) => {
  await login(page)
  await page.locator('.list').evaluate((el) => {
    el.scrollTop = 20 * 64
  })
  await expect(rows(page).first()).toBeVisible()
  const before = await page.locator('.list').evaluate((el) => el.scrollTop)
  await page.getByRole('button', { name: 'Theme and layout' }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Compact' }).click()
  await expect(html(page)).toHaveAttribute('data-density', 'compact')
  await expect.poll(() => page.locator('.list').evaluate((el) => el.scrollTop)).toBe((before / 64) * 52)
})

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test('Compact keeps the 44px targets of the phone, and every row keeps room for one', async ({ page }) => {
    await login(page)
    await page.evaluate(() => localStorage.setItem('webmail.density', 'compact'))
    await page.reload()
    await expect(html(page)).toHaveAttribute('data-density', 'compact')
    await expect(rows(page).first()).toBeVisible()
    const sizes = await page.evaluate(() => {
      const app = getComputedStyle(document.querySelector('.app') as Element)
      return [app.getPropertyValue('--h-sm'), app.getPropertyValue('--h-md'), app.getPropertyValue('--h-lg')]
    })
    expect(sizes).toEqual(['28px', '44px', '44px'])
    await expect(rows(page).first()).toHaveCSS('height', '52px')
  })
})

test('reading pane: Right and Bottom open a conversation beside or under the list, Off in place of it', async ({
  page,
}) => {
  await login(page)
  await page.goto(SETTINGS)
  const list = page.locator('.list-col')
  const reader = page.locator('.reader-col')
  await page.getByRole('radio', { name: 'Right', exact: true }).check()
  expect(await stored(page, 'webmail.pane')).toBe('right')
  await page.goto('/webmail/#/')
  const [l, r] = [
    (await list.boundingBox()) as { x: number; y: number; width: number },
    (await reader.boundingBox()) as { x: number; y: number; width: number },
  ]
  expect(r.x).toBeGreaterThanOrEqual(l.x + l.width)
  expect(r.y).toBe(l.y)

  await page.goto(SETTINGS)
  await page.getByRole('radio', { name: 'Bottom', exact: true }).check()
  expect(await stored(page, 'webmail.pane')).toBe('bottom')
  await page.goto('/webmail/#/')
  await expect(rows(page).first()).toBeVisible()
  const below = {
    list: (await list.boundingBox()) as { x: number; y: number; height: number; width: number },
    reader: (await reader.boundingBox()) as { x: number; y: number; height: number; width: number },
  }
  expect(below.reader.y).toBeGreaterThanOrEqual(below.list.y + below.list.height)
  expect(below.reader.x).toBe(below.list.x)
  expect(below.reader.height).toBeGreaterThan(100)
  await rows(page).first().click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await expect(list).toBeVisible()

  await page.goto(SETTINGS)
  await page.getByRole('radio', { name: 'Off', exact: true }).check()
  expect(await stored(page, 'webmail.pane')).toBeNull()
  await page.goto('/webmail/#/')
  await rows(page).first().click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await expect(list).toBeHidden()
})

test('reading pane: the choice an earlier version stored still applies', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('webmail.pane', 'right'))
  await login(page)
  await page.goto(SETTINGS)
  await expect(page.getByRole('radio', { name: 'Right', exact: true })).toBeChecked()
  await page.goto('/webmail/#/')
  await expect(page.locator('.reader-col')).toBeVisible()
})

test('list options: no preview, no avatars', async ({ page }) => {
  await login(page)
  await expect(page.locator('.row:not(.placeholder) .preview').first()).toBeVisible()
  const avatar = page.locator('.row:not(.placeholder) .avatar').first()
  expect((await avatar.boundingBox())?.width).toBe(32)
  await page.goto(SETTINGS)
  await page.getByLabel('Show a preview of each message').uncheck()
  await page.getByLabel('Show the sender’s initials').uncheck()
  await page.goto('/webmail/#/')
  await expect(rows(page).first()).toBeVisible()
  await expect(page.locator('.row:not(.placeholder) .preview').first()).toBeHidden()
  expect((await avatar.boundingBox())?.width).toBe(18)
  // the avatar is still the row's select button
  await avatar.click()
  await expect(rows(page).first()).toHaveClass(/selected/)
})

test('accent: a preset recolours the app, is kept after a reload, and Blue is the default', async ({ page }) => {
  await login(page)
  const blue = await accent(page)
  await page.goto(SETTINGS)
  await page.getByRole('radio', { name: 'Teal' }).check()
  await expect(html(page)).toHaveAttribute('data-accent', 'teal')
  expect(await accent(page)).not.toBe(blue)
  expect(await stored(page, 'webmail.accent')).toBe('teal')
  await page.reload()
  await expect(page.getByRole('radio', { name: 'Teal' })).toBeChecked()
  await page.getByRole('radio', { name: 'Blue' }).check()
  expect(await html(page).getAttribute('data-accent')).toBeNull()
  expect(await accent(page)).toBe(blue)
  expect(await stored(page, 'webmail.accent')).toBeNull()
})

test('accent: every preset shows in light and dark with readable text on a primary button', async ({ page }) => {
  await login(page)
  await page.goto(SETTINGS)
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    for (const name of ['Blue', 'Violet', 'Teal', 'Green', 'Rose', 'Orange']) {
      await page.getByRole('radio', { name }).check()
      const [fg, bg] = await page.evaluate(() => {
        const b = document.createElement('button')
        b.className = 'primary'
        document.body.append(b)
        const s = getComputedStyle(b)
        const out = [s.color, s.backgroundColor]
        b.remove()
        return out
      })
      expect(fg, `${name} ${scheme}`).not.toBe(bg)
    }
  }
})

test('sync: a choice follows the account to another device, which wins over its own older choice', async ({
  page,
  browser,
  request,
}) => {
  await login(page)
  await page.goto(SETTINGS)
  await page.getByRole('radio', { name: 'Dark', exact: true }).check()
  await page.getByRole('radio', { name: 'Compact', exact: true }).check()
  await page.getByRole('radio', { name: 'Bottom', exact: true }).check()
  await page.getByRole('radio', { name: 'Violet' }).check()
  await page.getByLabel('Show a preview of each message').uncheck()
  await accountHolds(request, ['accent', 'density', 'pane', 'preview', 'theme'])
  const second = await otherDevice(browser)
  await expect(html(second)).toHaveAttribute('data-theme', 'dark')
  await expect(html(second)).toHaveAttribute('data-density', 'compact')
  await expect(html(second)).toHaveAttribute('data-accent', 'violet')
  await expect(html(second)).toHaveAttribute('data-preview', 'off')
  expect(await stored(second, 'webmail.pane')).toBe('bottom')
  // the device's own copy follows, so the next start paints right
  expect(await stored(second, 'webmail.theme')).toBe('dark')
  // and a change there reaches the first device live
  await second.goto(SETTINGS)
  await second.getByRole('radio', { name: 'Light', exact: true }).check()
  await expect(html(page)).toHaveAttribute('data-theme', 'light')
  await second.context().close()
})

test('sync: a choice made before the account kept any moves to the account once', async ({
  page,
  browser,
  request,
}) => {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1')
      localStorage.setItem('webmail.theme', 'dark')
      localStorage.setItem('webmail.density', 'compact')
    }
  })
  await login(page)
  await expect(html(page)).toHaveAttribute('data-density', 'compact')
  await accountHolds(request, ['density', 'theme'])
  const second = await otherDevice(browser)
  await expect(html(second)).toHaveAttribute('data-theme', 'dark')
  await expect(html(second)).toHaveAttribute('data-density', 'compact')
  await second.context().close()
})

test('quick menu: theme, density and reading pane from the keyboard, and the way to all settings', async ({ page }) => {
  await login(page)
  const button = page.getByRole('button', { name: 'Theme and layout' })
  await button.focus()
  await page.keyboard.press('Enter')
  const menu = page.getByRole('menu', { name: 'Theme and layout' })
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Match the system' })).toHaveAttribute('aria-checked', 'true')
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Comfortable' })).toHaveAttribute('aria-checked', 'true')
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Off' })).toHaveAttribute('aria-checked', 'true')
  await menu.getByRole('menuitemcheckbox', { name: 'Compact' }).focus()
  await page.keyboard.press('Enter')
  await expect(html(page)).toHaveAttribute('data-density', 'compact')
  await expect(button).toBeFocused()
  await button.click()
  await menu.getByRole('menuitemcheckbox', { name: 'Right' }).click()
  await expect(page.locator('.reader-col')).toBeVisible()
  await button.click()
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Compact' })).toHaveAttribute('aria-checked', 'true')
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Right' })).toHaveAttribute('aria-checked', 'true')
  await menu.getByRole('menuitem', { name: 'All appearance settings' }).click()
  await expect(page).toHaveURL(/#\/settings\/appearance$/)
  await expect(page.getByRole('radio', { name: 'Compact', exact: true })).toBeChecked()
})

test('an empty folder says so with its own icon and line; the line fades in unless motion is reduced', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await login(page)
  await page.locator('[data-role=drafts] .folder-link').click()
  const empty = page.locator('.empty-wrap')
  await expect(empty.locator('.empty-title')).toHaveText('No drafts')
  await expect(empty.locator('.icon').first()).toBeVisible()
  await expect(empty).toHaveCSS('animation-name', 'empty-in')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(empty).toHaveCSS('animation-name', 'none')
})

test('an emptied Inbox says you are all caught up', async ({ page, request }) => {
  await reset(request, 2)
  await login(page)
  await page.getByLabel('Select all').check()
  await page.getByRole('toolbar').getByRole('button', { name: 'Archive' }).click()
  await expect(page.locator('.empty-title')).toHaveText('You’re all caught up')
})
