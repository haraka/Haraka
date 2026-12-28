import { expect, test } from '@playwright/test'
import { expectFits, sweepWidths } from '../support/fit.ts'
import { bareTexts, screenText } from '../support/screen-text.ts'
import { adminScreens, DATA, isServerText, showAdmin, TOKENS } from './sweep.ts'
import { OPERATOR, signIn } from './support.ts'

// The `sweeps` project runs before the rest (playwright.config.ts): the sweeps meet the seeded data, before other specs add queue items, lists and tenants of their own.

test('every screen of the admin UI fits at four widths in French', async ({ page }) => {
  test.setTimeout(600_000)
  const { screens, cleanup } = await adminScreens()
  try {
    await signIn(page, OPERATOR.username, OPERATOR.password)
    expectFits(await sweepWidths(page, Object.keys(screens), (screen) => showAdmin(page, 'fr-CA', screens, screen)))
  } finally {
    await cleanup()
  }
})

test('every text of every screen of the admin UI comes from the catalog in the pseudo-language', async ({ page }) => {
  test.setTimeout(600_000)
  const { screens, cleanup } = await adminScreens()
  const bare: string[] = []
  try {
    await signIn(page, OPERATOR.username, OPERATOR.password)
    for (const screen of Object.keys(screens)) {
      await showAdmin(page, 'en-XA', screens, screen)
      const texts = (await screenText(page, 'body', DATA)).filter((text) => !isServerText(text))
      for (const text of bareTexts(texts, TOKENS)) bare.push(`${screen}: ${text}`)
    }
  } finally {
    await cleanup()
  }
  expect(bare, 'text that bypasses the catalog').toEqual([])
})
