import { expect, test } from '@playwright/test'
import { answerText } from './dialog.ts'
import { assertWcagContrast, login, reset, rows, watchErrors } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const bg = (page: import('@playwright/test').Page) =>
  page.evaluate(() => getComputedStyle(document.body).backgroundColor)

test('dark mode follows the system, and the setting overrides it', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await login(page)
  expect(await bg(page)).toBe('rgb(20, 23, 30)')
  await page.goto('/webmail/#/settings/appearance')
  await page.getByLabel('Light').check()
  expect(await bg(page)).toBe('rgb(255, 255, 255)')
  await page.reload()
  await expect(page.getByLabel('Light')).toBeChecked()
  expect(await bg(page)).toBe('rgb(255, 255, 255)')
  await page.goto('/webmail/#/settings/appearance')
  await page.getByLabel('Match the system').check()
  expect(await bg(page)).toBe('rgb(20, 23, 30)')
})

test('wide screens get a centred, bounded shell; phones keep the full width', async ({ page }) => {
  const shell = page.locator('.app')
  const box = async () => (await shell.boundingBox()) as { x: number; width: number }
  const colours = () =>
    page.evaluate(() => [
      getComputedStyle(document.body).backgroundColor,
      getComputedStyle(document.querySelector('.app') as Element).backgroundColor,
    ])
  await page.setViewportSize({ width: 2560, height: 1000 })
  await login(page)
  expect(await box()).toMatchObject({ x: 440, width: 1680 })
  expect(await shell.evaluate((el) => getComputedStyle(el).borderLeftWidth)).toBe('1px')
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    const [outside, inside] = await colours()
    expect(outside, scheme).toBe(inside)
  }
  await page.getByRole('button', { name: /^Account / }).click()
  const menu = (await page.locator('.ctx-menu').boundingBox()) as { x: number; width: number }
  expect(menu.x + menu.width).toBeLessThanOrEqual(440 + 1680)
  await page.keyboard.press('Escape')

  await page.setViewportSize({ width: 1600, height: 900 })
  expect(await box()).toMatchObject({ x: 0, width: 1600 })
  expect(await shell.evaluate((el) => getComputedStyle(el).borderLeftWidth)).toBe('0px')
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await box()).toMatchObject({ x: 0, width: 390 })
  expect(await bg(page)).toBe('rgb(20, 23, 30)')
})

test('mobile: one pane at a time, folders in a drawer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await login(page)
  await expect(page.locator('.sidebar')).not.toBeInViewport()
  await page.getByRole('button', { name: 'Folders' }).click()
  await expect(page.locator('.sidebar')).toBeInViewport()
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(page.locator('.sidebar')).not.toBeInViewport()
  await rows(page).first().click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await expect(page.locator('.list')).toBeHidden()
  await page.getByRole('button', { name: 'Back' }).click()
  await expect(page.locator('.list')).toBeVisible()
})

test('shell: app rail, search scoped to the app, the sidebar toggle is remembered, labelled toolbar', async ({
  page,
}) => {
  await login(page)
  const apps = page.getByRole('navigation', { name: 'Apps' })
  await expect(apps.getByRole('tab', { name: 'Mail' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeVisible()
  await expect(page.getByRole('toolbar').getByRole('button', { name: 'Archive' })).toBeVisible()
  await expect(page.getByRole('toolbar').getByText('Archive')).toBeVisible()
  await apps.getByRole('tab', { name: 'Contacts' }).click()
  await expect(page.getByRole('searchbox', { name: 'Search contacts' })).toBeVisible()
  await page.keyboard.press('/')
  await expect(page.getByRole('searchbox', { name: 'Search contacts' })).toBeFocused()
  await page.keyboard.press('Escape')
  // the app name is a switcher
  await page.getByRole('button', { name: 'Contacts', exact: true }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Mail' }).click()
  await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeVisible()

  await page.getByRole('button', { name: 'Hide the sidebar' }).click()
  await expect(page.locator('.sidebar')).toBeHidden()
  await page.reload()
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
  await expect(page.locator('.sidebar')).toBeHidden()
  await page.getByRole('button', { name: 'Show the sidebar' }).click()
  await expect(page.locator('[data-role=inbox]')).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('webmail.sidebar'))).toBe(null)

  // appearance from the account menu
  await page.getByRole('button', { name: /^Account / }).click()
  await page.getByRole('menuitem', { name: 'Appearance' }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Dark' }).click()
  expect(await bg(page)).toBe('rgb(20, 23, 30)')
  await page.getByRole('button', { name: /^Account / }).click()
  await page.getByRole('menuitem', { name: 'Appearance' }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Match the system' }).click()
})

test('empty states say what is missing; a long folder list can be filtered', async ({ page }) => {
  await login(page)
  await page.getByRole('tab', { name: 'Flagged' }).click()
  await expect(page.locator('.empty')).toHaveText('No flagged messages')
  await expect(page.locator('.empty svg')).toBeVisible()
  await page.getByRole('tab', { name: 'All' }).click()
  for (const name of ['One', 'Two', 'Three']) {
    await page.getByRole('button', { name: 'New folder' }).click()
    await answerText(page, `Project ${name}`, 'Create')
    await expect(page.locator(`[data-mailbox="Project ${name}"]`)).toBeVisible()
  }
  const find = page.getByRole('searchbox', { name: 'Find a folder' })
  await find.fill('two')
  await expect(page.locator('.folder')).toHaveCount(1)
  await expect(page.locator('[data-mailbox="Project Two"]')).toBeVisible()
  await find.fill('')
  await expect(page.locator('[data-role=inbox]')).toBeVisible()
})

test('design system: unified control scale, integer headings, no horizontal overflow at 1440x900 and 900x800 (light & dark)', async ({
  page,
}) => {
  const errors = watchErrors(page)

  const checkScreen = async (name: string) => {
    const metrics = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth
      const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => Number.parseFloat(getComputedStyle(el).fontSize))
      const toolbarButtons = Array.from(
        document.querySelectorAll('.toolbar button, .list-head button, .cal-toolbar button'),
      )
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => ({
          cls: el.className,
          h: Math.round(el.getBoundingClientRect().height),
          bg: getComputedStyle(el).backgroundColor,
        }))
      const allButtons = Array.from(document.querySelectorAll('button'))
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => ({
          cls: el.className,
          h: Math.round(el.getBoundingClientRect().height),
        }))
      return { overflow, headings, toolbarButtons, allButtons }
    })
    expect(metrics.overflow, `${name}: horizontal overflow`).toBeLessThanOrEqual(0)
    for (const fs of metrics.headings) {
      expect(Number.isInteger(fs), `${name}: non-integer heading font-size ${fs}`).toBe(true)
    }
    for (const b of metrics.toolbarButtons) {
      expect([28, 32, 36], `${name}: toolbar button height ${b.h} (${b.cls})`).toContain(b.h)
    }
    return metrics
  }

  // 1. Login screen (light & dark)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/webmail/')
  await expect(page.locator('.login-logo')).toBeVisible()
  await checkScreen('login-1440')
  await assertWcagContrast(page, 'login-1440-light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await assertWcagContrast(page, 'login-1440-dark')
  await page.emulateMedia({ colorScheme: 'light' })

  const checkAvatarContrast = async (name: string) => {
    const ratios = await page.evaluate(() => {
      const parseRgb = (s: string): [number, number, number] => {
        const m = s.match(/rgba?\((\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)/)
        if (!m) return [0, 0, 0]
        return [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255]
      }
      const lum = ([r, g, b]: [number, number, number]) => {
        const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
      }
      const avatars = Array.from(document.querySelectorAll('.avatar:not(.photo)')).filter(
        (el) => (el as HTMLElement).offsetParent !== null,
      )
      return avatars.map((el) => {
        const cs = getComputedStyle(el)
        const l1 = lum(parseRgb(cs.color))
        const l2 = lum(parseRgb(cs.backgroundColor))
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
        return { text: el.textContent?.trim() ?? '', fg: cs.color, bg: cs.backgroundColor, ratio }
      })
    })
    expect(ratios.length, `${name}: expected visible avatars`).toBeGreaterThan(0)
    for (const a of ratios) {
      expect(
        a.ratio,
        `${name}: avatar "${a.text}" contrast ${a.ratio.toFixed(2)}:1 (${a.fg} on ${a.bg})`,
      ).toBeGreaterThanOrEqual(4.5)
    }
  }

  // 2. Mail list (light, 1440x900)
  await login(page)
  const mailMetrics = await checkScreen('mail-1440-light')
  await checkAvatarContrast('mail-1440-light')
  await assertWcagContrast(page, 'mail-1440-light')
  // Search shortcut badge is visible when idle and hides on focus
  await expect(page.locator('.search-kbd')).toBeVisible()
  await page.getByRole('searchbox', { name: 'Search mail' }).focus()
  await expect(page.locator('.search-kbd')).toBeHidden()
  await page.keyboard.press('Escape')
  // Distinct non-avatar/non-rail button heights on Mail should stay tight (28/32/36)
  const stdHeights = new Set(
    mailMetrics.allButtons
      .filter((b) => !b.cls.includes('rail-app') && !b.cls.includes('avatar') && !b.cls.includes('message-head'))
      .map((b) => b.h),
  )
  for (const h of stdHeights) {
    expect([28, 32, 36], `mail-1440-light: unexpected control height ${h}`).toContain(h)
  }

  // 3. Reader (light)
  await rows(page).first().click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await checkScreen('reader-1440-light')
  await assertWcagContrast(page, 'reader-1440-light')

  // 4. Compose (light)
  await page.keyboard.press('c')
  await expect(page.getByRole('region', { name: 'Compose' })).toBeVisible()
  await checkScreen('compose-1440-light')
  await assertWcagContrast(page, 'compose-1440-light')
  await page.keyboard.press('Escape')

  // 5. Settings (light)
  await page.goto('/webmail/#/settings/identities')
  await expect(page.locator('.settings-body')).toBeVisible()
  await checkScreen('settings-1440-light')
  await assertWcagContrast(page, 'settings-1440-light')

  // 6. Dark mode across Mail, Reader, Settings
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/webmail/#/')
  await expect(rows(page).first()).toBeVisible()
  expect(await bg(page)).toBe('rgb(20, 23, 30)')
  await checkScreen('mail-1440-dark')
  await checkAvatarContrast('mail-1440-dark')
  await assertWcagContrast(page, 'mail-1440-dark')
  await rows(page).first().click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await assertWcagContrast(page, 'reader-1440-dark')
  await page.goto('/webmail/#/settings/identities')
  await expect(page.locator('.settings-body')).toBeVisible()
  await assertWcagContrast(page, 'settings-1440-dark')
  await page.goto('/webmail/#/')
  await expect(rows(page).first()).toBeVisible()

  // 7. Narrow desktop viewport (900x800, dark & light)
  await page.setViewportSize({ width: 900, height: 800 })
  await checkScreen('mail-900-dark')
  await page.emulateMedia({ colorScheme: 'light' })
  await checkScreen('mail-900-light')

  // Ignore the expected sandbox block on the hostile-HTML test fixture message.
  expect(errors.filter((e) => !e.includes('about:srcdoc'))).toEqual([])
})

test('the rail offers Files only when the server has the filenode capability', async ({ page, request }) => {
  await login(page)
  await expect(page.getByRole('tab', { name: 'Files' })).toBeVisible()
  const r = await request.post('/__test/reset', { data: { count: 60, files: false } })
  expect(r.ok()).toBe(true)
  await login(page)
  await expect(page.getByRole('tab', { name: 'Contacts' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Files' })).toHaveCount(0)
})
