import { expect, test } from '@playwright/test'
import { expectFits, sweepWidths } from '../support/fit.ts'
import { bareTexts, screenText } from '../support/screen-text.ts'
import { adminScreens, DATA, isServerText, showAdmin, TOKENS } from './sweep.ts'
import { OPERATOR, signIn } from './support.ts'

test('every screen of the admin UI fits at four widths in French', async ({ page }) => {
  test.setTimeout(600_000)
  const screens = await adminScreens()
  await signIn(page, OPERATOR.username, OPERATOR.password)
  expectFits(await sweepWidths(page, Object.keys(screens), (screen) => showAdmin(page, 'fr-CA', screens, screen)))
})

test('every text of every screen of the admin UI comes from the catalog in the pseudo-language', async ({ page }) => {
  test.setTimeout(600_000)
  const screens = await adminScreens()
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const bare: string[] = []
  for (const screen of Object.keys(screens)) {
    await showAdmin(page, 'en-XA', screens, screen)
    for (const text of bareTexts(
      (await screenText(page, 'body', DATA)).filter((text) => !isServerText(text)),
      TOKENS,
    ))
      bare.push(`${screen}: ${text}`)
  }
  expect(bare, 'text that bypasses the catalog').toEqual([])
})
