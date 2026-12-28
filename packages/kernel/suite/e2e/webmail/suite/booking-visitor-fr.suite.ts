import { expect, type Page, test } from '@playwright/test'
import { suiteLogin } from '../phone.ts'
import { ALICE } from './global-setup.ts'
import { bookOrigin, reachMailDomain } from './mail-domain.ts'
import { englishLeft, fitsWidth, notPseudo, openIn } from './localized.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London' })
test.describe.configure({ mode: 'serial' })
test.beforeEach(({ context }) => reachMailDomain(context))
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'ignoreErrors' }))

// biome-ignore lint/suspicious/noExplicitAny: tests walk JMAP JSON responses freely
type Json = Record<string, any>

const SCREEN = 'main.book'
/** What a person or the server typed, and what `Intl` writes: the pseudo-language leaves them alone. */
const DATA =
  '.book-owner, .book-head h1, .book-description, .book-facts a, .book-zone select, .book-week h2, .book-days, .book-day h3, .book-times, .book-when, .book-form h2, input, textarea'
const NAMED = '.book-days button'
/** The English words of the visitor screens before they were translated. */
const ENGLISH = [
  'Time zone',
  'Earlier',
  'Later',
  'Days',
  'Loading',
  'No free times',
  'Name',
  'Email',
  'optional',
  'Website',
  'Back',
  'Book',
  'Booking',
  'Booked',
  'Cancelled',
  'Cancel booking',
  'Add to calendar',
  'Reschedule',
  'Pick a new time',
  'Keep this time',
  'Join video call',
  'moved',
  'Someone just took',
]
const FRENCH_DATE =
  /^(?:dimanche|lundi|mardi|mercredi|jeudi|vendredi|samedi) \d{1,2}(?:er)? (?:janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre) \d{4}/

const FRENCH_DAY = new RegExp(`${FRENCH_DATE.source.replace(' \\d{4}', '')}$`)

const slugFor = (project: string) => `fr-${project}`
const host = () => new URL(bookOrigin()).host

/** The owner's JMAP, signed in with her password: the page's language, and the event a booking made. */
async function owner(page: Page, name: string, args: (accountId: string) => Record<string, unknown>) {
  const headers = { authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}` }
  const session = (await (await page.request.get('/jmap/session', { headers })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['https://harakamail.com/jmap/booking'] as string
  const res = await page.request.post('/jmap/api', {
    headers,
    data: {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars', 'https://harakamail.com/jmap/booking'],
      methodCalls: [[name, { accountId, ...args(accountId) }, 'a']],
    },
  })
  expect(res.ok()).toBe(true)
  return ((await res.json()) as { methodResponses: [string, Json, string][] }).methodResponses[0]?.[1] ?? {}
}

const visit = (page: Page, slug: string, path: string, headers: Record<string, string> = {}) =>
  page.request.get(`/book/${slug}${path}`, { headers: { host: host(), ...headers } })

const setPageLanguage = async (page: Page, slug: string, language: string) => {
  const pages = await owner(page, 'BookingPage/get', () => ({}))
  const id = (pages.list as { id: string; slug: string }[]).find((p) => p.slug === slug)?.id
  const set = await owner(page, 'BookingPage/set', () => ({ update: { [id as string]: { language } } }))
  expect(set.updated).toBeTruthy()
}

const firstSlot = async (page: Page, slug: string): Promise<string> => {
  const from = new Date().toISOString()
  const to = new Date(Date.now() + 7 * 86_400_000).toISOString()
  const slots = (await (await visit(page, slug, `/slots?from=${from}&to=${to}`)).json()) as {
    slots: { start: string }[]
  }
  return slots.slots[0]?.start as string
}

test('the owner picks the language of a page in the editor', async ({ page, browserName }, info) => {
  const slug = slugFor(info.project.name)
  await suiteLogin(page, browserName, ALICE, '#/settings/booking')
  await page.getByRole('button', { name: 'New booking page' }).click()
  const form = page.getByRole('form', { name: 'New booking page' })
  await form.getByLabel('Title').fill(`Intro ${info.project.name}`)
  await form.getByLabel('Address').fill(slug)
  await form.getByLabel('Shown as').fill('Alice Example')
  await form.getByLabel('Description').fill('Une demi-heure pour faire connaissance.')
  const language = form.getByLabel('Page language')
  await expect(language).toHaveValue('')
  await expect(language.locator('option')).toHaveText(['Visitor’s language', 'English', 'Français (Canada)'])
  await language.selectOption('fr-CA')
  await form.getByRole('checkbox', { name: 'Email me about bookings' }).uncheck()
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('listitem', { name: `Intro ${info.project.name}` })).toBeVisible()

  await page
    .getByRole('listitem', { name: `Intro ${info.project.name}` })
    .getByRole('button', { name: 'Edit' })
    .click()
  await expect(
    page.getByRole('form', { name: `Edit Intro ${info.project.name}` }).getByLabel('Page language'),
  ).toHaveValue('fr-CA')
  await page.getByRole('button', { name: 'Cancel' }).click()

  // the same field in the owner's own French
  await openIn(page, 'fr-CA', '#/settings/booking')
  await page
    .getByRole('listitem', { name: `Intro ${info.project.name}` })
    .getByRole('button', { name: 'Modifier' })
    .click()
  const fr = page.getByLabel('Langue de la page')
  await expect(fr).toHaveValue('fr-CA')
  await expect(fr.locator('option')).toHaveText(['Langue de la personne visiteuse', 'English', 'Français (Canada)'])
})

test('the page language beats the browser’s, and ?lang= beats the page’s', async ({ page }, info) => {
  const slug = slugFor(info.project.name)
  const english = { 'accept-language': 'en-US,en;q=0.9' }
  const owned = await visit(page, slug, '', english)
  expect(owned.headers()['content-language']).toBe('fr-CA')
  expect(owned.headers().vary).toMatch(/accept-language/i)
  const html = await owned.text()
  expect(html).toContain('<html lang="fr-CA" data-lang="fr-CA">')
  expect(html).toContain('<title>Réserver une plage horaire</title>')
  const asked = await visit(page, slug, '?lang=en', english)
  expect(await asked.text()).toContain('data-lang="en"')
  expect((await visit(page, 'nobody-here', '', { 'accept-language': 'fr-CA' })).status()).toBe(404)
})

test('a visitor books, moves and cancels in French', async ({ page }, info) => {
  const slug = slugFor(info.project.name)
  // the browser asks for English; the page's own language wins, with no English before the first paint
  await page.goto(`${bookOrigin()}/book/${slug}`)
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
  await expect(page).toHaveTitle(`Intro ${info.project.name}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Intro ${info.project.name}`)
  await expect(page.locator('.book-facts')).toContainText('30\u00a0min')
  await expect(page.getByLabel('Fuseau horaire')).toBeVisible()
  await expect(page.getByRole('button', { name: /^‹ Plus tôt$/ })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Plus tard ›' })).toBeEnabled()
  await expect(page.getByRole('group', { name: 'Jours' })).toBeVisible()
  const times = page.locator('.book-times button')
  await expect(times.first()).toBeVisible()
  expect(await page.getByRole('button', { pressed: true }).getAttribute('aria-label')).toMatch(FRENCH_DAY)
  const label = (await times.first().getAttribute('aria-label')) as string
  expect(label).toMatch(FRENCH_DATE)
  // WebKit writes `9:00`, Chromium `9 h 00`
  expect(label).toMatch(/\d{1,2}(?: h |:)\d{2}$/)
  expect(await englishLeft(page, SCREEN, ENGLISH)).toEqual([])
  await fitsWidth(page, info, 'visitor slots', SCREEN)

  await times.first().click()
  await expect(page.getByRole('heading', { level: 2 })).toHaveText(label)
  await page.getByRole('textbox', { name: 'Nom' }).fill('Léa Tremblay')
  await page.getByRole('textbox', { name: 'Courriel' }).fill(`lea.${info.project.name}@remote.test`)
  await page.getByRole('textbox', { name: 'Note (facultative)' }).fill('À bientôt!')
  expect(await englishLeft(page, SCREEN, ENGLISH)).toEqual([])
  await fitsWidth(page, info, 'visitor form', SCREEN)
  // the refusal comes in French too: a name of spaces only
  await page.getByRole('textbox', { name: 'Nom' }).fill('   ')
  await page.getByRole('textbox', { name: 'Nom' }).evaluate((e) => e.removeAttribute('required'))
  await page.getByRole('button', { name: 'Réserver' }).click()
  await expect(page.getByRole('alert')).toHaveText('Le champ nom est obligatoire.')
  await page.getByRole('textbox', { name: 'Nom' }).fill('Léa Tremblay')
  await page.getByRole('button', { name: 'Réserver' }).click()

  await expect(page.getByRole('heading', { name: 'Réservation confirmée' })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/book/${slug}/b/[A-Za-z0-9_-]{44}$`))
  await expect(page.getByRole('link', { name: 'Ajouter au calendrier' })).toHaveAttribute('href', /event\.ics$/)
  await expect(page.locator('.book-when')).toHaveText(label)
  expect(await englishLeft(page, SCREEN, ENGLISH)).toEqual([])
  await fitsWidth(page, info, 'visitor booked', SCREEN)

  await page.getByRole('button', { name: 'Changer l’heure' }).click()
  await expect(page.getByRole('heading', { name: 'Choisissez une nouvelle plage horaire' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Garder cette heure' })).toBeVisible()
  await fitsWidth(page, info, 'visitor move', SCREEN)
  await page.locator('.book-times button').nth(1).click()
  await expect(page.locator('.book-when')).toHaveText(/ · déplacée$/)

  page.once('dialog', (d) => {
    expect(d.message()).toBe('Annuler cette réservation?')
    void d.accept()
  })
  await page.getByRole('button', { name: 'Annuler la réservation' }).click()
  await expect(page.getByRole('heading', { name: 'Réservation annulée' })).toBeVisible()
  await expect(page.getByText('Votre réservation a été annulée. Un avis a été envoyé à Alice Example.')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Réserver une autre heure' })).toBeVisible()
  expect(await englishLeft(page, SCREEN, ENGLISH)).toEqual([])
  await fitsWidth(page, info, 'visitor cancelled', SCREEN)
})

test('the pseudo-language wraps every text of the visitor screens', async ({ page }, info) => {
  const slug = slugFor(info.project.name)
  await page.goto(`${bookOrigin()}/book/${slug}?lang=en-XA`)
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
  await expect(page.locator('.book-times button').first()).toBeVisible()
  expect(await notPseudo(page, SCREEN, DATA, NAMED), 'the slots').toEqual([])
  await page.locator('.book-times button').first().click()
  await expect(page.locator('form.book-form')).toBeVisible()
  expect(await notPseudo(page, SCREEN, DATA, NAMED), 'the form').toEqual([])
})

test('the event text and the .ics keep the visitor’s language when the page changes', async ({ page }, info) => {
  const slug = slugFor(info.project.name)
  const book = async (name: string, headers: Record<string, string>) => {
    const res = await page.request.post(`/book/${slug}/book`, {
      headers: { host: host(), ...headers },
      data: {
        start: await firstSlot(page, slug),
        name,
        email: `${name.slice(0, 4)}.${info.project.name}@remote.test`,
        note: 'Merci',
      },
    })
    expect(res.status()).toBe(201)
    const url = ((await res.json()) as { url: string }).url
    return url.slice(url.lastIndexOf('/') + 1)
  }
  const eventOf = async (name: string): Promise<Json> => {
    const { ids } = await owner(page, 'CalendarEvent/query', () => ({}))
    const { list } = await owner(page, 'CalendarEvent/get', () => ({ ids }))
    return (list as Json[]).find((e) => String(e.title).includes(name)) as Json
  }
  // the browser says English, the page says French: the booking is French
  const first = await book('Alex Gagné', { 'accept-language': 'en-US' })
  const french = await eventOf('Alex Gagné')
  expect(french.description).toContain('Réservation faite par Alex Gagné <')
  expect(french.description).toContain('Note\u00a0: Merci')
  expect(french.description).toContain('Annuler ou modifier la réservation\u00a0: ')
  expect(french['harakamail.com:booking'].language).toBe('fr-CA')

  // the page turns English: the stored text and the .ics stay French, the next booking is English
  await setPageLanguage(page, slug, 'en')
  expect((await eventOf('Alex Gagné')).description).toBe(french.description)
  const ics = await visit(page, slug, `/b/${first}/event.ics`, { 'accept-language': 'en-US' })
  expect(ics.headers()['content-language']).toBe('fr-CA')
  expect(await ics.text()).toMatch(/SUMMARY;LANGUAGE=fr-CA:Intro \w+ avec Alice Example/)
  const second = await book('Blake Roy', { 'accept-language': 'fr-CA' })
  const english = await eventOf('Blake Roy')
  expect(english.description).toContain('Booked by Blake Roy <')
  expect(english['harakamail.com:booking'].language).toBe('en')

  for (const token of [first, second])
    await page.request.post(`/book/${slug}/b/${token}/cancel`, { headers: { host: host() }, data: {} })
  await setPageLanguage(page, slug, '')
})
