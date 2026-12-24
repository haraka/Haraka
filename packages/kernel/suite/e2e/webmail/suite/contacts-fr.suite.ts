import { expect, test } from '@playwright/test'
import { suiteLogin } from '../phone.ts'
import { answerConfirm, answerText } from '../dialog.ts'
import { ALICE } from './global-setup.ts'
import { destroyContact, englishLeft, fitsWidth, notPseudo, openIn, revealSidebar, seedContact } from './localized.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London' })
test.describe.configure({ mode: 'serial' })

const SCREEN = '.contacts-list, .contact-pane, .calendar-list'
/** What a person typed or the server stored, which the pseudo-language leaves alone. */
const DATA = 'kbd, .card-row, .avatar, .letter, [data-book], .contact-head, dd, .letter-group, input, textarea, select'
const SIDEBAR = 'nav.sidebar'
const NAMED = 'article.contact-card, [data-book]'
const ENGLISH = [
  'New contact',
  'First name',
  'Last name',
  'Address book',
  'Address books',
  'All contacts',
  'New address book',
  'Add email',
  'Add phone',
  'Add address',
  'Add a photo',
  'Remove photo',
  'Street',
  'City',
  'Region',
  'Postcode',
  'Country',
  'Save',
  'Cancel',
  'Edit',
  'Delete',
  'Write',
  'Invite',
  'Call',
  'Recent mail',
  'Upcoming events',
  'Nothing planned',
  'Loading',
  'No mail yet',
  'Find all conversations',
  'Work email',
  'Mobile phone',
]
test.beforeEach(async ({ page, browserName }) => {
  await suiteLogin(page, browserName, ALICE)
})

/** One name per project, so a contact left by a failed run does not meet the next. */
const eloise = (tag: string) => {
  const full = `Éloïse Émond ${tag}`
  return {
    full,
    card: {
      name: {
        full,
        components: [
          { kind: 'given', value: 'Éloïse' },
          { kind: 'surname', value: `Émond ${tag}` },
        ],
      },
      emails: { e1: { address: 'eloise@example.org', contexts: { work: true } } },
      phones: { p1: { number: '+1 514 555 0100', features: { mobile: true } } },
      addresses: {
        a1: {
          components: [
            { kind: 'name', value: '1 rue Sainte-Catherine' },
            { kind: 'locality', value: 'Montréal' },
            { kind: 'region', value: 'QC' },
            { kind: 'postcode', value: 'H2X 1K4' },
            { kind: 'country', value: 'Canada' },
          ],
        },
      },
      notes: { n1: { note: 'Écrit des romans' } },
    },
  }
}

test.describe('a phone shows no editor for a new contact (has-open follows the route only)', () => {
  test.skip(({ isMobile }) => isMobile, 'a phone has no new-contact editor')
  test('a new contact in French', async ({ page }, info) => {
    const made = 'Émilie Étienne'
    await openIn(page, 'fr-CA', '#/contacts')
    await expect(page.locator('.contacts-list[data-status=ready]')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Carnets d’adresses' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Tous les contacts' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'VIP', exact: true })).toBeVisible()
    await fitsWidth(page, info, 'contacts list', SCREEN)
    await page.getByRole('button', { name: 'Nouveau contact' }).first().click()
    const form = page.getByRole('form', { name: 'Modifier le contact' })
    await expect(form.getByLabel('Prénom')).toBeFocused()
    await form.getByLabel('Prénom').fill('Émilie')
    await form.getByLabel('Nom de famille').fill('Étienne')
    await form.getByRole('button', { name: 'Ajouter un courriel' }).click()
    await form.getByLabel('Courriel 1', { exact: true }).fill('emilie@example.org')
    await form.getByLabel('Type du courriel 1').selectOption('work')
    await expect(form.getByLabel('Type du courriel 1').locator('option')).toHaveText(['Autre', 'Travail', 'Domicile'])
    await form.getByRole('button', { name: 'Ajouter un téléphone' }).click()
    await form.getByLabel('Téléphone 1', { exact: true }).fill('+1 514 555 0100')
    await form.getByRole('button', { name: 'Ajouter une adresse' }).click()
    await form.getByLabel('Rue 1').fill('1 rue Sainte-Catherine')
    await form.getByLabel('Ville 1').fill('Montréal')
    await form.getByLabel('Région 1').fill('QC')
    await form.getByLabel('Code postal 1').fill('H2X 1K4')
    await form.getByLabel('Pays 1').fill('Canada')
    expect(await englishLeft(page, SCREEN, ENGLISH)).toEqual([])
    await form.getByRole('button', { name: 'Enregistrer' }).click()
    const card = page.getByRole('article', { name: made })
    await expect(card).toBeVisible()
    await expect(card.locator('dt', { hasText: 'Courriel (travail)' })).toBeVisible()
    await card.getByRole('button', { name: 'Supprimer' }).click()
    await answerConfirm(page, 'Supprimer')
    await expect(page.locator('.card-row', { hasText: made })).toHaveCount(0)
  })
})

test('a contact in French: the list, the card, the editor and the address books', async ({ page, request }, info) => {
  const { full: NAME, card: seed } = eloise(info.project.name)
  const id = await seedContact(request, seed)
  try {
    await openIn(page, 'fr-CA', '#/contacts')
    await expect(page.locator('.contacts-list[data-status=ready]')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Carnets d’adresses' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Tous les contacts' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'VIP', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Nouveau carnet d’adresses' })).toBeVisible()
    // surname first: É sorts and groups with E
    await expect(page.locator('.letter-group', { has: page.locator('.card-row', { hasText: NAME }) })).toHaveAttribute(
      'aria-label',
      'E',
    )
    expect(await englishLeft(page, SCREEN, ENGLISH)).toEqual([])
    await fitsWidth(page, info, 'contacts list', SCREEN)

    await page.locator('.card-row', { hasText: NAME }).click()
    const card = page.getByRole('article', { name: NAME })
    await expect(card).toBeVisible()
    await expect(card.locator('dt', { hasText: 'Courriel (travail)' })).toBeVisible()
    await expect(card.locator('dt', { hasText: 'Téléphone (cellulaire)' })).toBeVisible()
    await expect(card.locator('dt', { hasText: 'Adresse' })).toBeVisible()
    await expect(card.locator('dt', { hasText: 'Notes' })).toBeVisible()
    await expect(card.locator('.vip-toggle')).toHaveAttribute('title', 'Ajouter aux VIP')
    await expect(card.getByRole('button', { name: 'Écrire' }).first()).toBeVisible()
    await expect(card.getByRole('link', { name: 'Appeler' })).toBeVisible()
    await expect(card.getByRole('button', { name: 'eloise@example.org' })).toHaveAttribute(
      'title',
      'Écrire à eloise@example.org',
    )
    await expect(card.getByRole('heading', { name: 'Courriels récents' })).toBeVisible()
    expect(await englishLeft(page, SCREEN, ENGLISH)).toEqual([])
    await fitsWidth(page, info, 'contact card', SCREEN)

    await card.getByRole('button', { name: 'Modifier' }).click()
    const form = page.getByRole('form', { name: 'Modifier le contact' })
    await expect(form.getByLabel('Prénom')).toHaveValue('Éloïse')
    await expect(form.getByLabel('Type du courriel 1').locator('option')).toHaveText(['Autre', 'Travail', 'Domicile'])
    await expect(form.getByLabel('Type du téléphone 1').locator('option')).toHaveText([
      'Autre',
      'Cellulaire',
      'Travail',
      'Domicile',
    ])
    await expect(form.getByLabel('Code postal 1')).toHaveValue('H2X 1K4')
    expect(await englishLeft(page, SCREEN, ENGLISH)).toEqual([])
    await fitsWidth(page, info, 'contact editor', SCREEN)
    await form.getByRole('button', { name: 'Annuler' }).click()

    // an open card hides the top bar of a phone, and with it the button of the folders drawer
    await openIn(page, 'fr-CA', '#/contacts')
    await revealSidebar(page, SIDEBAR)
    await page.getByRole('button', { name: 'Nouveau carnet d’adresses' }).click()
    await expect(
      page.getByRole('dialog', { name: 'Nouveau carnet d’adresses' }).getByLabel('Nom du nouveau carnet d’adresses'),
    ).toBeVisible()
    await answerText(page, 'Travail', 'Créer')
    const book = page.locator('[data-book="Travail"]')
    await expect(book).toBeVisible()
    expect(await englishLeft(page, SCREEN, ENGLISH)).toEqual([])
    await revealSidebar(page, SIDEBAR)
    await book.hover()
    await book.locator('button[title="Supprimer «\u00a0Travail\u00a0»"]').click()
    await expect(
      page.getByRole('dialog', { name: 'Supprimer le carnet d’adresses «\u00a0Travail\u00a0» et ses contacts?' }),
    ).toBeVisible()
    await answerConfirm(page, 'Supprimer')
    await expect(book).toHaveCount(0)

    // the drawer of the folders covers the list on a phone
    await openIn(page, 'fr-CA', '#/contacts')
    await page.locator('.card-row', { hasText: NAME }).click()
    await page.getByRole('article', { name: NAME }).getByRole('button', { name: 'Supprimer' }).click()
    await expect(page.getByRole('dialog', { name: `Supprimer «\u00a0${NAME}\u00a0»?` })).toBeVisible()
    await answerConfirm(page, 'Supprimer')
    await expect(page.locator('.card-row', { hasText: NAME })).toHaveCount(0)
  } finally {
    await destroyContact(request, id)
  }
})

test('contacts in the pseudo-language: every text is wrapped', async ({ page, request }, info) => {
  const { full: NAME, card: seed } = eloise(info.project.name)
  const id = await seedContact(request, seed)
  try {
    await openIn(page, 'en-XA', '#/contacts')
    await expect(page.locator('.contacts-list[data-status=ready]')).toBeVisible()
    await expect(page.locator('.card-row', { hasText: NAME })).toBeVisible()
    expect(await notPseudo(page, SCREEN, DATA, NAMED), 'the list and the address books').toEqual([])
    await revealSidebar(page, SIDEBAR)
    await page.locator('button.new-folder').click()
    await expect(page.getByRole('dialog')).toBeVisible()
    expect(await notPseudo(page, 'dialog', 'input'), 'the question for a new address book').toEqual([])
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await openIn(page, 'en-XA', '#/contacts')
    await page.locator('.card-row', { hasText: NAME }).click()
    const card = page.getByRole('article', { name: NAME })
    await expect(card).toBeVisible()
    expect(await notPseudo(page, SCREEN, DATA, NAMED), 'the card').toEqual([])
    await card.locator('.contact-actions button:has(+ button.danger)').click()
    await expect(page.locator('form.card-editor')).toBeVisible()
    expect(await notPseudo(page, SCREEN, DATA, NAMED), 'the editor').toEqual([])
  } finally {
    await destroyContact(request, id)
  }
})
