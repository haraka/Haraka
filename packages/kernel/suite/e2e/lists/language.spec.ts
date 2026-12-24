import { expect, type Page, test } from '@playwright/test'
import { expectFitsWidth, expectNoEnglish, screenText } from '../support/screen-text.ts'

const LIST = '/lists/team@example.com'
const ARCHIVE = `${LIST}/archive/`

/** The screens of the archive and of the list's public pages, each with the French that must show on it. */
const SCREENS = [
  {
    name: 'months',
    path: ARCHIVE,
    french: ['Archives\u00a0: Team', 'Mois', 'Messages', 'Téléchargement', 'décembre 2026'],
  },
  {
    name: 'a month',
    path: `${ARCHIVE}2026-12`,
    french: ['Télécharger 2026-12.mbox', '(sans objet)', 'personne inconnue, 9 déc. 2026, 14 h 00 UTC', 'Rechercher'],
  },
  {
    name: 'a message',
    path: `${ARCHIVE}msg/h3@example.com`,
    french: ['lien permanent', 'Toute la conversation', 'sans nom (application/octet-stream, 1,5\u00a0Ko)'],
  },
  { name: 'an HTML message', path: `${ARCHIVE}msg/h1@example.com`, french: ['lien permanent'] },
  {
    name: 'a search',
    path: `${ARCHIVE}search?q=nothing-here`,
    french: ['Recherche\u00a0: nothing-here', 'Aucun résultat.'],
  },
  { name: 'an empty search', path: `${ARCHIVE}search`, french: ['Saisissez un mot ou une expression à rechercher.'] },
  {
    name: 'the homepage',
    path: `${LIST}/`,
    french: ['Écrire à la liste\u00a0: team@example.com', 'S’abonner', 'Votre adresse courriel'],
  },
  {
    name: 'the subscribe form',
    path: '/lists/subscribe?l=team%40example.com',
    french: ['S’abonner à team@example.com', 'Adresse courriel'],
  },
  { name: 'the confirm form', path: '/lists/confirm?t=0', french: ['Confirmer'] },
  {
    name: 'the unsubscribe form',
    path: '/lists/unsubscribe?l=x&a=bob%40else.test&t=0',
    french: ['Désabonner bob@else.test?', 'Se désabonner'],
  },
] as const

/** English words these screens had before they were translated; none may show in French. */
const ENGLISH = [
  'Search',
  'Download',
  'Month',
  'Posts',
  'Addresses',
  'shortened',
  'harvesters',
  'permalink',
  'Whole',
  'unknown',
  'unnamed',
  'subject',
  'Nothing',
  'found',
  'Type',
  'phrase',
  'Subscribe',
  'Unsubscribe',
  'Confirm',
  'Your address',
  'Post to',
  'Read the',
  'Subscription',
  'This link',
  'Dec',
  'PM',
  'KB',
]

/** Text that is the list's own or a person's: names, subjects, addresses, dates of the data. */
const DATA = [
  /^Team$/,
  /^(?:Eve|Shiny|Long|Just a body\.)$/,
  /^mbox$/,
  /^\p{L}+ \d{4}$/u,
  /^[\w.…]+@[\w.-]+$/,
  /^[\w <…>.@]+ · \p{L}{3} \d/u,
  /^\S+, \p{L}{3} \d/u,
]

const readable = async (page: Page, path: string) => {
  await page.goto(path)
  await expect(page.locator('main, body').first()).toBeVisible()
  return screenText(page)
}

test.describe('in French', () => {
  test.use({ locale: 'fr-CA' })

  for (const screen of SCREENS) {
    test(`${screen.name} is French and keeps no English`, async ({ page }) => {
      const texts = await readable(page, screen.path)
      await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
      const shown = (await page.locator('body').textContent()) ?? ''
      for (const french of screen.french) expect(shown, french).toContain(french)
      expectNoEnglish(texts, ENGLISH)
    })
  }

  test('an HTML post says its frame in French once the script has run', async ({ page }) => {
    await page.goto(`${ARCHIVE}msg/h1@example.com`)
    await expect(page.locator('div.post iframe.html')).toHaveAttribute('title', 'Message')
  })

  test('each screen fits the phone: no sideways scroll, no cut button', async ({ page }, info) => {
    const widths: string[] = []
    for (const screen of SCREENS) {
      await page.goto(screen.path)
      const { viewport } = await expectFitsWidth(page)
      const right = await page.evaluate(() =>
        Math.round(Math.max(...[...document.querySelectorAll('body *')].map((e) => e.getBoundingClientRect().right))),
      )
      widths.push(`${screen.name}: ${right}/${viewport}`)
      // the pseudo-language is about a third longer than English: a layout that holds it has room for French
      await page.goto(`${screen.path}${screen.path.includes('?') ? '&' : '?'}lang=en-XA`)
      await expectFitsWidth(page)
    }
    console.log(`${info.project.name} fr-CA widths (right edge of the widest element/viewport): ${widths.join('; ')}`)
  })
})

test.describe('in English', () => {
  test('answers a browser in English with English pages and the language headers', async ({ page }) => {
    const response = await page.goto(`${ARCHIVE}2026-12`)
    expect(response?.headers()['content-language']).toBe('en')
    expect(response?.headers().vary).toBe('Accept-Language')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(page.getByRole('button', { name: 'Search' })).toBeVisible()
    await expect(page.getByText('Dec 9, 2026, 2:00 PM UTC')).toBeVisible()
  })
})

test.describe('in the pseudo-language', () => {
  for (const screen of SCREENS) {
    test(`${screen.name}: every text of the catalog is pseudo-localized`, async ({ page }) => {
      const texts = await readable(page, `${screen.path}${screen.path.includes('?') ? '&' : '?'}lang=en-XA`)
      expect(texts.length).toBeGreaterThan(0)
      const bare = texts.filter(
        (t) =>
          /\p{L}/u.test(t) &&
          !t.startsWith('[') &&
          !t.endsWith(']') &&
          !DATA.some((pattern) => pattern.test(t)) &&
          !/^\d{4}-\d{2}(?:\.mbox)?$/.test(t),
      )
      expect(bare, 'text that bypasses the catalog').toEqual([])
    })
  }
})
