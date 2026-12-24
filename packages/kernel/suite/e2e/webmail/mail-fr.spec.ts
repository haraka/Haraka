import { expect, type Locator, type Page, test } from '@playwright/test'
import { login, reset, rows } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const NB = '\u00a0'

/** The text of this package's screens that is not mail: the list header, the empty states, the reader's bars and details. */
const CHROME = [
  '.list-head',
  '.search-errors',
  '.list-pane .empty',
  '.count-pill',
  '.reader-bar',
  '.reader .empty',
  '.recipients',
  '.card-tools',
  '.details',
  '.reply-bar',
  '.attachments',
  '.row-actions',
  '.dialog',
  '[role=menu]',
]

/** Words the screens showed before they were translated; none may remain in French. */
const ENGLISH = [
  'Archive',
  'Delete',
  'Reply',
  'Forward',
  'Unread',
  'Flagged',
  'Newest first',
  'Mark read',
  'Mark unread',
  'Select all',
  'Move to',
  'Details',
  'Group into conversations',
  'Reading pane',
  'Compose',
  'Shortcuts',
  'Back',
  'Message source',
  'Download',
  'Unsubscribe',
  'Quoted text',
  'Invitation',
  'Going',
]

/** Every text a person reads inside the given places, attributes (`title`, `aria-label`) included, leaf by leaf. */
async function chromeTexts(page: Page, places: readonly string[] = CHROME): Promise<string[]> {
  return page.evaluate((selectors) => {
    const seen: string[] = []
    const skip =
      'kbd, time, .ctx-hint, .person, .sender, .subject, .preview, .from, .addr, .thread-count, .source-view, iframe'
    for (const root of document.querySelectorAll(selectors.join(','))) {
      if (!(root as HTMLElement).checkVisibility()) continue
      for (const el of [root, ...root.querySelectorAll('*')]) {
        if (el.closest(skip) !== null) continue
        for (const attr of ['title', 'aria-label']) {
          const v = el.getAttribute(attr)
          if (v) seen.push(v)
        }
        const own = [...el.childNodes].flatMap((n) => (n.nodeType === 3 ? [n.textContent ?? ''] : []))
        const text = own.join(' ').replace(/\s+/g, ' ').trim()
        if (text) seen.push(text)
      }
    }
    return seen
  }, places as string[])
}

async function noEnglishLeft(page: Page): Promise<void> {
  const texts = await chromeTexts(page)
  const english = texts.filter((t) => ENGLISH.some((w) => new RegExp(`(^|[^\\p{L}])${w}($|[^\\p{L}])`, 'u').test(t)))
  expect(english).toEqual([])
}

async function openIn(page: Page, lang: string, hash = ''): Promise<void> {
  await login(page)
  await page.goto(`/webmail/?lang=${lang}${hash}`)
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(page.locator('html')).toHaveAttribute('lang', lang)
}

const menu = (page: Page) => page.getByRole('menu').first()
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })

async function openFirstThread(page: Page): Promise<void> {
  await expect(rows(page).first()).toBeVisible()
  await page.getByRole('button', { name: 'Afficher le volet de lecture' }).click()
  await rows(page).nth(2).click()
  await expect(page.locator('.reader .message.expanded').first()).toBeVisible()
}

test.describe('the mail list in French', () => {
  test('tabs, row actions, the Actions menu, the count and the empty states speak French', async ({ page }) => {
    await openIn(page, 'fr-CA')
    await expect(rows(page).first()).toBeVisible()
    const tabs = page.getByRole('tablist', { name: 'Afficher' })
    await expect(tabs.getByRole('tab')).toHaveText(['Tous', 'Non lus', 'Avec drapeau', 'VIP'])
    await expect(page.getByLabel('Tout sélectionner')).toBeVisible()
    await expect(page.locator('.count-pill')).toHaveText(new RegExp(`^1–\\d+ de [\\d${NB}]+$`))
    await rows(page).first().hover()
    const row = rows(page).first()
    for (const name of ['Archiver', 'Supprimer', 'Ajouter un drapeau'])
      await expect(row.getByRole('button', { name })).toHaveCount(1)
    await page.getByRole('button', { name: 'Actions', exact: true }).click()
    for (const name of ['Trier', 'Regrouper en conversations', 'Annuler', 'Tout sélectionner', 'Volet de lecture'])
      await expect(menu(page).getByText(name, { exact: true })).toBeAttached()
    await item(page, 'Trier').click()
    await expect(page.getByRole('menuitemcheckbox', { name: 'Plus récents d’abord' })).toBeVisible()
    await noEnglishLeft(page)
    await page.keyboard.press('Escape')

    await tabs.getByRole('tab', { name: 'Avec drapeau' }).click()
    await expect(page.locator('.list-pane .empty-title')).toHaveText('Aucun message avec drapeau')
    await tabs.getByRole('tab', { name: 'Non lus' }).click()
    await noEnglishLeft(page)
  })

  test('a search that finds nothing, and one that cannot be read, say so in French and keep the operators', async ({
    page,
  }) => {
    await openIn(page, 'fr-CA', `#/search/${encodeURIComponent('zzzqqq')}`)
    await expect(page.locator('.list-pane .empty-title')).toHaveText('Aucun message ne correspond à votre recherche')
    await page.goto(`/webmail/?lang=fr-CA#/search/${encodeURIComponent('before:zzz in:nowhere')}`)
    const errors = page.locator('.search-errors')
    await expect(errors).toContainText('impossible de lire before:zzz')
    await expect(errors).toContainText(`aucun dossier «${NB}nowhere${NB}»`)
    await expect(page.locator('.search-hint')).toContainText('Les opérateurs de recherche restent en anglais')
    await noEnglishLeft(page)
  })

  test('the row menu and the toasts: whole sentences, with the count agreeing', async ({ page }) => {
    await openIn(page, 'fr-CA')
    await expect(rows(page).first()).toBeVisible()
    await rows(page).nth(2).click({ button: 'right' })
    for (const name of [
      'Ouvrir',
      'Répondre',
      'Transférer',
      'Archiver',
      'Supprimer',
      'Déplacer vers',
      'Signaler comme pourriel',
      'Afficher la source',
    ])
      await expect(item(page, name)).toBeVisible()
    await noEnglishLeft(page)
    await item(page, 'Archiver').click()
    await expect(page.getByRole('status')).toContainText('1 conversation archivée')
    for (const i of [0, 1]) await rows(page).nth(i).getByRole('button', { name: 'Sélectionner' }).click()
    await expect(page.locator('.sel-count')).toHaveText('2 éléments sélectionnés')
    await rows(page).nth(1).click({ button: 'right' })
    await item(page, 'Déplacer vers').hover()
    await expect(page.getByRole('menuitem', { name: 'Corbeille', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page
      .getByRole('button', { name: 'Tout marquer comme lu' })
      .first()
      .click()
      .catch(() => {})
  })
})

test.describe('the reader in French', () => {
  test('toolbar, recipients, details, folder chips and the source dialog', async ({ page }) => {
    await openIn(page, 'fr-CA')
    await openFirstThread(page)
    const reader = page.locator('.reader')
    await expect(reader.getByRole('toolbar', { name: 'Actions de la conversation' })).toBeVisible()
    await expect(reader.locator('.reply-bar button')).toHaveText([/Répondre/, /Répondre à tous/, /Transférer/])
    await expect(reader.locator('.recipients').first()).toContainText(/^à /)
    await expect(reader.locator('.recipients .chip').first()).toHaveText('Boîte de réception')
    await expect(reader.getByRole('button', { name: 'Ouvrir dans un nouvel onglet' })).toBeVisible()
    await reader.getByRole('button', { name: 'Détails' }).first().click()
    await expect(reader.locator('.details dt')).toHaveText(['De', 'À', 'Cc', 'Date', 'Taille'])
    await expect(reader.locator('.details dd').last()).toHaveText(/^\d+(,\d)?\u00a0[oKM]/)
    await noEnglishLeft(page)
    await reader.getByRole('button', { name: 'Actions', exact: true }).first().click()
    for (const name of [
      'Marquer comme non lu',
      'Ajouter un drapeau',
      'Afficher la source',
      'Télécharger en fichier .eml',
    ])
      await expect(item(page, name)).toBeVisible()
    await item(page, 'Afficher la source').click()
    const dialog = page.getByRole('dialog', { name: 'Source du message' })
    await expect(dialog.locator('.source-view')).toContainText('Subject:')
    await expect(dialog.getByRole('button', { name: 'Fermer' })).toBeVisible()
    await noEnglishLeft(page)
  })

  test('the empty reader and the conversation position', async ({ page }) => {
    await openIn(page, 'fr-CA')
    await page.getByRole('button', { name: 'Afficher le volet de lecture' }).click()
    await expect(page.locator('.reader .empty-title')).toHaveText('Sélectionnez une conversation pour la lire')
    await expect(page.locator('.reader .empty-hints')).toContainText('Rédiger')
    await rows(page).nth(1).click()
    await expect(page.locator('.thread-nav > span')).toHaveText(/^\d+ de [\d\s\u00a0]+$/)
    await expect(page.getByRole('button', { name: 'Conversation suivante' })).toBeVisible()
    await noEnglishLeft(page)
  })
})

test.describe('the pseudo-language', () => {
  test('every text of the list and the reader is pseudo-localized', async ({ page }) => {
    await openIn(page, 'en-XA')
    await expect(rows(page).first()).toBeVisible()
    await page
      .getByRole('button', { name: /^\[.*\]$/ })
      .first()
      .waitFor({ state: 'attached' })
    const leaves = async (): Promise<string[]> => {
      const texts = await chromeTexts(page)
      return texts.filter((t) => /\p{L}/u.test(t) && !/\[/u.test(t))
    }
    expect(await leaves()).toEqual([])
    await rows(page).nth(2).click({ button: 'right' })
    await expect(menu(page)).toBeVisible()
    expect(await leaves()).toEqual([])
    await page.keyboard.press('Escape')
    await page.locator('.list-head .icon-btn').last().click()
    await rows(page).nth(2).click()
    await expect(page.locator('.reader .message.expanded').first()).toBeVisible()
    expect(await leaves()).toEqual([])
  })
})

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
