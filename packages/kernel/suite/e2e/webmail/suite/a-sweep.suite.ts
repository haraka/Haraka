import { expect, test } from '@playwright/test'
import { expectFits, sweepWidths } from '../../support/fit.ts'
import { bareTexts, screenText } from '../../support/screen-text.ts'
import { suiteLogin } from '../phone.ts'
import { ALICE } from './global-setup.ts'
import { destroyContact, seedContact } from './localized.ts'
import { DATA, isSeededMail, showWebmail, TOKENS, WEBMAIL_SCREENS } from './sweep.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London' })

// The file name sorts first: the sweeps meet the seeded mail, before other specs add events, folders and bookings of their own.

/** A contact with a name and an address, for the contact screens. */
async function withContact(request: Parameters<typeof seedContact>[0], run: () => Promise<void>): Promise<void> {
  const id = await seedContact(request, {
    name: { full: 'Éloïse Émond' },
    emails: { e1: { address: 'e@example.org' } },
  })
  try {
    await run()
  } finally {
    await destroyContact(request, id)
  }
}

test('every screen of the webmail fits at four widths in French', async ({ page, request, browserName }) => {
  test.setTimeout(600_000)
  await suiteLogin(page, browserName, ALICE)
  await withContact(request, async () => {
    expectFits(await sweepWidths(page, Object.keys(WEBMAIL_SCREENS), (screen) => showWebmail(page, 'fr-CA', screen)))
  })
})

test('every text of every screen of the webmail comes from the catalog in the pseudo-language', async ({
  page,
  request,
  browserName,
}) => {
  test.setTimeout(600_000)
  await suiteLogin(page, browserName, ALICE)
  const bare: string[] = []
  await withContact(request, async () => {
    for (const screen of Object.keys(WEBMAIL_SCREENS)) {
      await showWebmail(page, 'en-XA', screen)
      for (const text of bareTexts(
        (await screenText(page, 'body', DATA)).filter((t) => !isSeededMail(t)),
        TOKENS,
      ))
        bare.push(`${screen}: ${text}`)
    }
  })
  expect(bare, 'text that bypasses the catalog').toEqual([])
})
