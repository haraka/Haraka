import { expect, type Locator, type Page, test } from '@playwright/test'
import { login, reset, rows } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

async function openIn(page: Page, lang: string, hash = ''): Promise<void> {
  await login(page)
  await page.goto(`/webmail/?lang=${lang}${hash}`)
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(page.locator('html')).toHaveAttribute('lang', lang)
}

/** Measured, not looked at: the width of what is on screen and of the controls a person taps. */
async function widths(page: Page, controls: readonly Locator[]): Promise<{ page: number; buttons: number[] }> {
  const overflow = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    width: innerWidth,
  }))
  expect(overflow.scroll, 'the page is wider than the screen').toBeLessThanOrEqual(overflow.width)
  const buttons: number[] = []
  for (const control of controls) {
    const clipped = await control.evaluate((el) => el.scrollWidth > el.clientWidth + 1)
    expect(clipped, `clipped: ${await control.textContent()}`).toBe(false)
    buttons.push(Math.round((await control.boundingBox())?.width ?? 0))
  }
  return { page: overflow.width, buttons }
}

test.describe('a phone in French', () => {
  test('the list and the reader fit the width, and no main button is clipped', async ({ page }, info) => {
    // the phone projects have their own screens; the desktop project gets a narrow one
    if (info.project.name === 'chromium') await page.setViewportSize({ width: 360, height: 780 })
    await openIn(page, 'fr-CA')
    await expect(rows(page).first()).toBeVisible()
    const list = await widths(page, [
      ...(await page.locator('.list-head .tab').all()),
      page.locator('.list-head .tool').first(),
    ])
    await rows(page).nth(2).click()
    await expect(page.locator('.reader .message.expanded').first()).toBeVisible()
    const reader = await widths(page, [
      ...(await page.locator('.reply-bar button').all()),
      page.locator('.reader-bar .back-btn'),
    ])
    info.annotations.push({
      type: 'widths',
      description: JSON.stringify({ viewport: page.viewportSize(), list, reader }),
    })
    await page.screenshot({ path: info.outputPath('reader-fr.png') })
  })
})
