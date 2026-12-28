import { expect, test } from '@playwright/test'
import { suiteLogin } from '../phone.ts'
import { answerConfirm } from '../dialog.ts'
import { ALICE } from './global-setup.ts'
import { bookingApi } from './mail-domain.ts'
import { englishLeft, fitsWidth, notPseudo, openIn } from './localized.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London' })
test.describe.configure({ mode: 'serial' })

const SCREEN = '.booking-settings, .booking-editor'
/** Weekday names and dates come from `Intl`, which the pseudo-language leaves alone. */
const DATA =
  '.booking-day label.check, kbd, .booking-page-main strong, .booking-link, .booking-item, .booking-slug, input, textarea, select'
const NAMED = '.booking-page[aria-label], form.booking-editor'
const ENGLISH = [
  'Booking pages',
  'New booking page',
  'No booking pages yet',
  'Copy link',
  'Turn off',
  'Turn on',
  'Edit',
  'Delete',
  'Upcoming bookings',
  'None yet',
  'Join video call',
  'Available hours',
  'Add hours',
  'Title',
  'Shown as',
  'Duration',
  'Start times every',
  'Time zone',
  'Minimum notice',
  'Days ahead',
  'Buffer before',
  'Buffer after',
  'Bookings per day',
  'Location',
  'Add bookings to',
  'Default calendar',
  'Check for conflicts in',
  'All calendars',
  'Email me about bookings',
  'Page is on',
  'Save',
  'Cancel',
  'Monday',
  'Saturday',
  'Sunday',
  'Off',
]
const DAYS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche']

test.beforeEach(async ({ page, browserName }) => {
  await suiteLogin(page, browserName, ALICE)
})

test('booking pages in French: make a page, read the bookings, refuse a taken address, delete', async ({
  page,
}, info) => {
  const slug = `bonjour-${info.project.name}`
  const title = `Appel d’introduction ${info.project.name}`
  await openIn(page, 'fr-CA', '#/settings/booking')
  await expect(page.getByRole('heading', { name: 'Pages de réservation' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Réservations à venir' })).toBeVisible()
  await fitsWidth(page, info, 'booking pages', SCREEN)

  await page.getByRole('button', { name: 'Nouvelle page de réservation' }).click()
  const form = page.getByRole('form', { name: 'Nouvelle page de réservation' })
  await expect(form.getByRole('heading', { name: 'Nouvelle page de réservation' })).toBeVisible()
  await form.getByLabel('Titre').fill(title)
  await form.getByLabel('Adresse').fill(slug)
  await form.getByLabel('Nom affiché').fill('Alice Exemple')
  await expect(form.getByLabel('Nom affiché')).toHaveAttribute('placeholder', 'Votre nom affiché')
  await expect(form.getByLabel('Fuseau horaire')).toBeVisible()
  await expect(form.getByLabel('Durée, en minutes')).toHaveValue('30')
  await expect(form.getByLabel('Préavis minimum, en heures')).toBeVisible()
  await expect(form.getByLabel('Réservations par jour')).toHaveAttribute('placeholder', 'Aucune limite')
  await expect(form.locator('.booking-day label.check')).toHaveText(DAYS)
  await expect(form.getByLabel('Heure de début, lundi')).toHaveValue('09:00')
  await expect(form.getByLabel('Fin, lundi')).toHaveValue('17:00')
  await expect(form.getByRole('button', { name: 'Retirer la plage horaire du lundi, de 09:00 à 17:00' })).toBeVisible()
  await form.getByRole('checkbox', { name: 'Samedi' }).check()
  await form.getByLabel('Fin, samedi').fill('12:00')
  await form.getByRole('checkbox', { name: 'Me prévenir par courriel des réservations' }).uncheck()
  expect(await englishLeft(page, SCREEN, ENGLISH)).toEqual([])
  await fitsWidth(page, info, 'booking editor', SCREEN)
  await form.getByRole('button', { name: 'Enregistrer' }).click()

  const row = page.getByRole('listitem', { name: title })
  await expect(row).toBeVisible()
  await expect(row.getByText('30\u00a0min')).toBeVisible()
  await expect(row.getByRole('button', { name: 'Copier le lien' })).toBeVisible()
  await expect(row.getByRole('button', { name: 'Désactiver' })).toBeVisible()
  expect(await englishLeft(page, SCREEN, ENGLISH)).toEqual([])
  await fitsWidth(page, info, 'booking page row', SCREEN)

  await row.getByRole('button', { name: 'Désactiver' }).click()
  await expect(row.locator('.chip')).toHaveText('Désactivée')
  await expect(row.getByRole('button', { name: 'Activer' })).toBeVisible()
  await row.getByRole('button', { name: 'Activer' }).click()
  await expect(row.locator('.chip')).toHaveCount(0)

  await row.getByRole('button', { name: 'Modifier' }).click()
  await expect(page.getByRole('form', { name: `Modifier «\u00a0${title}\u00a0»` })).toBeVisible()
  await page.getByRole('button', { name: 'Annuler' }).click()

  // the same address twice: the refusal comes in French
  await page.getByRole('button', { name: 'Nouvelle page de réservation' }).click()
  const again = page.getByRole('form', { name: 'Nouvelle page de réservation' })
  await again.getByLabel('Titre').fill('Doublon')
  await again.getByLabel('Adresse').fill(slug)
  await again.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByRole('status')).toContainText('Cette adresse est déjà utilisée. Choisissez-en une autre.')
  await again.getByRole('button', { name: 'Annuler' }).click()

  // a booking from a visitor, listed with a French date
  const from = new Date().toISOString()
  const to = new Date(Date.now() + 7 * 86_400_000).toISOString()
  const slots = (await (await bookingApi(page).get(`/book/${slug}/slots?from=${from}&to=${to}`)).json()) as {
    slots: { start: string }[]
  }
  const booked = await bookingApi(page).post(`/book/${slug}/book`, {
    data: {
      start: slots.slots[0]?.start,
      name: `Otto FR ${info.project.name}`,
      email: 'otto@remote.test',
      note: 'À bientôt',
    },
  })
  expect(booked.status()).toBe(201)
  await openIn(page, 'fr-CA', '#/settings/booking')
  const item = page.locator('.booking-item', { hasText: `Otto FR ${info.project.name}` })
  // WebKit writes `9:00`, Chromium `9 h 00`
  await expect(item.locator('time').first()).toHaveText(
    /^(dim|lun|mar|mer|jeu|ven|sam)\.? \d{1,2} (janv|févr|mars|avr|mai|juin|juil|août|sept|oct|nov|déc)\.?,? (?:à )?\d{1,2}(?: h |:)\d{2}$/,
  )
  await fitsWidth(page, info, 'upcoming booking', SCREEN)

  await page.getByRole('listitem', { name: title }).getByRole('button', { name: 'Supprimer' }).click()
  const ask = page.getByRole('dialog', { name: `Supprimer la page «\u00a0${title}\u00a0»?` })
  await expect(ask).toContainText('Ses réservations restent dans votre calendrier.')
  await answerConfirm(page, 'Supprimer')
  await expect(page.getByRole('listitem', { name: title })).toHaveCount(0)
})

test('booking pages in the pseudo-language: every text is wrapped', async ({ page }) => {
  await openIn(page, 'en-XA', '#/settings/booking')
  await expect(page.locator('.booking-settings')).toBeVisible()
  expect(await notPseudo(page, SCREEN, DATA, NAMED), 'the list').toEqual([])
  await page.locator('.booking-settings .form-foot button.primary').click()
  await expect(page.locator('form.booking-editor')).toBeVisible()
  expect(await notPseudo(page, SCREEN, DATA, NAMED), 'the editor').toEqual([])
})
