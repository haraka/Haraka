import type { Page } from '@playwright/test'
import { adminScreens } from '../../admin-ui/sweep.ts'
import { expectFits, sweepWidths } from '../../support/fit.ts'
import { assertWcagContrast, expect, OPERATOR, signIn, test } from './support.ts'

/** Shows `screen`, the operator already signed in, and waits until it has loaded. */
async function show(page: Page, lang: string, screens: Readonly<Record<string, string>>, screen: string) {
  await page.goto(`/admin/?lang=${lang}${screens[screen]}`)
  await expect(page.locator('header.topbar')).toBeVisible()
  await expect(page.locator('main#main')).toBeVisible()
  await expect(page.locator('#page-title')).toBeVisible()
  // hash routes change the view in place: wait for the cards to finish loading
  await expect(page.locator('.loading')).toHaveCount(0)
  await page.waitForLoadState('networkidle')
  if (screen === 'menu') {
    const menu = page.locator('.menu-button')
    if (await menu.isVisible()) await menu.click()
  }
}

test('AD-SHELL-026: every screen fits at 375, 390, 412 and 1280 px in English', async ({ page }) => {
  const { screens, cleanup } = await adminScreens()
  try {
    await signIn(page, OPERATOR.username, OPERATOR.password)
    expectFits(
      await sweepWidths(
        page,
        Object.keys(screens),
        (screen) => show(page, 'en', screens, screen),
        [375, 390, 412, 1280],
      ),
    )
  } finally {
    await cleanup()
  }
})

test('AD-SHELL-027: no visible text under 4.5:1 on any screen, light and dark', async ({ page }) => {
  const { screens, cleanup } = await adminScreens()
  const failures: string[] = []
  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await signIn(page, OPERATOR.username, OPERATOR.password)
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme })
      for (const screen of Object.keys(screens)) {
        await show(page, 'en', screens, screen)
        await assertWcagContrast(page, `${screen} (${scheme})`).catch((e: Error) =>
          failures.push(e.message.split('\n').slice(0, 6).join('\n')),
        )
      }
    }
  } finally {
    await cleanup()
  }
  expect(failures.join('\n'), 'contrast').toBe('')
})

test('AD-SHELL-028: every form control and link on every screen has an accessible name', async ({ page }) => {
  const { screens, cleanup } = await adminScreens()
  const unnamed: string[] = []
  try {
    await signIn(page, OPERATOR.username, OPERATOR.password)
    for (const screen of Object.keys(screens)) {
      await show(page, 'en', screens, screen)
      const found = await page.evaluate(() => {
        const text = (el: Element | null) => (el?.textContent ?? '').trim()
        const named = (el: Element): boolean => {
          const input = el as HTMLInputElement
          if (el.getAttribute('aria-label')?.trim()) return true
          const by = el.getAttribute('aria-labelledby')
          if (by?.split(/\s+/).some((id) => text(document.getElementById(id)))) return true
          if (input.labels?.length && [...input.labels].some((l) => text(l))) return true
          if (el.closest('label') && text(el.closest('label'))) return true
          if (['BUTTON', 'A', 'SUMMARY'].includes(el.tagName) && text(el)) return true
          return Boolean(el.getAttribute('title')?.trim())
        }
        return [...document.querySelectorAll('input:not([type=hidden]), select, textarea, button, a[href], summary')]
          .filter((el) => (el as HTMLElement).checkVisibility() && !named(el))
          .map((el) => el.outerHTML.slice(0, 100))
      })
      for (const f of found) unnamed.push(`${screen}: ${f}`)
    }
  } finally {
    await cleanup()
  }
  expect(unnamed, 'controls without a name').toEqual([])
})

test('AD-SHELL-029: every card section has one heading of its own, inside it, with a unique id', async ({ page }) => {
  const { screens, cleanup } = await adminScreens()
  const problems: string[] = []
  try {
    await signIn(page, OPERATOR.username, OPERATOR.password)
    for (const screen of Object.keys(screens)) {
      await show(page, 'en', screens, screen)
      const found = await page.evaluate(() => {
        const out: string[] = []
        const ids = new Map<string, number>()
        for (const el of document.querySelectorAll('[id]')) ids.set(el.id, (ids.get(el.id) ?? 0) + 1)
        for (const card of document.querySelectorAll('section.card')) {
          const id = card.getAttribute('aria-labelledby')
          const heading = id ? document.getElementById(id) : null
          if (!id || !heading) out.push(`no heading for ${card.className}`)
          else if (!card.contains(heading) || !/^H[1-6]$/.test(heading.tagName) || !heading.textContent?.trim())
            out.push(`heading ${id} is not a filled heading inside its card`)
          else if (ids.get(id) !== 1) out.push(`id ${id} is not unique`)
        }
        return out
      })
      for (const f of found) problems.push(`${screen}: ${f}`)
    }
  } finally {
    await cleanup()
  }
  expect(problems).toEqual([])
})
