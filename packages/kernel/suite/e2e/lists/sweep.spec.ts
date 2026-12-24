import { expect, test } from '@playwright/test'
import { expectFits, sweepWidths } from '../support/fit.ts'

const LIST = '/lists/team@example.com'
const SCREENS: Readonly<Record<string, string>> = {
  'archive months': `${LIST}/archive/`,
  'archive month': `${LIST}/archive/2026-12`,
  'archive message': `${LIST}/archive/msg/h3@example.com`,
  'archive html message': `${LIST}/archive/msg/h1@example.com`,
  'archive search': `${LIST}/archive/search?q=nothing-here`,
  'list home': `${LIST}/`,
  subscribe: '/lists/subscribe?l=team%40example.com',
  confirm: '/lists/confirm?t=0',
  unsubscribe: '/lists/unsubscribe?l=x&a=bob%40else.test&t=0',
}

test('every public page of a list fits at four widths in French', async ({ page }) => {
  expectFits(
    await sweepWidths(page, Object.keys(SCREENS), async (screen) => {
      await page.goto(`${SCREENS[screen]}${SCREENS[screen]?.includes('?') ? '&' : '?'}lang=fr-CA`)
      await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    }),
  )
})
