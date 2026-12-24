import { expect, type Page, test } from '@playwright/test'
import { planningDay } from '../../../test/webmail/support/suite-dates.ts'
import { ALICE } from './global-setup.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const NB = '\u00a0'

async function login(page: Page): Promise<void> {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

/** Opens the invitation message found by `subject` in the given language; the search goes by the URL. */
async function open(page: Page, lang: string, subject: string) {
  await page.goto(`/webmail/?lang=${lang}#/search/${encodeURIComponent(`subject:"${subject}"`)}`)
  await expect(page.locator('html')).toHaveAttribute('lang', lang)
  await page
    .locator('.row')
    .filter({ has: page.locator('.subject', { hasText: new RegExp(`^${subject}$`) }) })
    .click()
  return page.locator('section.invite')
}

test('invitation cards in French: date and time in the language, the sentences, the badges', async ({ page }) => {
  await login(page)
  const day = planningDay()
  const date = new Intl.DateTimeFormat('fr-CA', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(day))
  let invite = await open(page, 'fr-CA', 'Invitation: Planning')
  await expect(invite.getByRole('heading', { name: 'Planning' })).toBeVisible()
  // 09:00 in New York is 14:00 in London; the range reads "de … à …" in French
  await expect(invite).toContainText(new RegExp(`${date.replace(/\s/g, '\\s')}, de 14\\sh\\s00 à 15\\sh\\s00`))
  await expect(invite).toContainText(`Personne organisatrice${NB}: Dave Lister <dave@example.net>`)
  await expect(invite.getByText('Y serez-vous?', { exact: true })).toBeVisible()
  await invite.locator('.rsvp button').first().click()
  await expect(page.getByRole('status')).toContainText(`Réponse envoyée${NB}: `)
  await expect(invite).toContainText(`Votre réponse${NB}: `)
  await invite.getByRole('button', { name: 'Afficher dans le calendrier' }).click()
  await expect(page).toHaveURL(new RegExp(`#/calendar/week/${day}$`))

  invite = await open(page, 'fr-CA', 'Updated invitation: Planning')
  await expect(invite.locator('.badge')).toHaveText('Mise à jour')
  await expect(invite).toContainText('de 15 h 00 à 16 h 00')
  await invite.locator('.rsvp button').nth(1).click()
  await expect(invite.locator('.badge')).toHaveCount(0)
  invite = await open(page, 'fr-CA', 'Invitation: Planning')
  await expect(invite).toContainText('Une version plus récente se trouve dans votre calendrier.')

  invite = await open(page, 'fr-CA', 'Cancelled: Planning')
  await expect(invite.locator('.badge')).toHaveText('Annulée')
  await invite.getByRole('button', { name: 'Retirer du calendrier' }).click()
  await expect(page.getByRole('status')).toContainText('Événement retiré de votre calendrier')
  await expect(invite.getByRole('button', { name: 'Retirer du calendrier' })).toHaveCount(0)
})

test('the invitation card in the pseudo-language: nothing of it stays English', async ({ page }) => {
  await login(page)
  const invite = await open(page, 'en-XA', 'Invitation: Planning')
  await expect(invite).toBeVisible()
  const leaves = await invite.evaluate((card) => {
    const seen: string[] = []
    for (const el of [card, ...card.querySelectorAll('*')]) {
      if (el.closest('time, .invite-date, .rsvp button') !== null) continue
      for (const attr of ['aria-label', 'title']) {
        const v = el.getAttribute(attr)
        if (v) seen.push(v)
      }
      const own = [...el.childNodes].flatMap((n) => (n.nodeType === 3 ? [n.textContent ?? ''] : []))
      const text = own.join(' ').replace(/\s+/g, ' ').trim()
      if (text) seen.push(text)
    }
    return seen
  })
  const english = leaves.filter((t) => /\p{L}/u.test(t) && !t.includes('['))
  // the title, place and organizer come from the message
  expect(english.filter((t) => !/Planning|Room 4|Dave Lister|\d/.test(t))).toEqual([])
})
