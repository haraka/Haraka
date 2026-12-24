import { expect, type Page, test } from '@playwright/test'
import { answerConfirm, answerText } from './dialog.ts'
import { reset } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

/** English words the shell and sign-in page had before the catalog; none may show in French. */
const ENGLISH = [
  'Sign in',
  'Email address',
  'Password',
  'Keep me signed in',
  'Compose',
  'Inbox',
  'Drafts',
  'Sent',
  'Trash',
  'Archive',
  'Folders',
  'New folder',
  'Search mail',
  'Settings',
  'Sign out',
  'Keyboard shortcuts',
  'Calendar',
  'Files',
  'Scheduled',
  'unread',
  'used',
  'Cancel',
  'Appearance',
]
const chrome = '.rail, .topbar, .sidebar'

async function signIn(page: Page, language: 'fr-CA' | 'en-XA' | 'en', password = 'alice-password'): Promise<void> {
  await page.goto(`/webmail/?lang=${language}`)
  await page.locator('input[name=username]').fill('alice@example.com')
  await page.locator('input[name=password]').fill(password)
  await page.locator('button[type=submit]').click()
}

async function ready(page: Page): Promise<void> {
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
}

const englishLeft = async (page: Page, selector: string): Promise<string[]> => {
  const text = await page
    .locator(selector)
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).textContent).join('\n'))
  return ENGLISH.filter((word) => new RegExp(`\\b${word}\\b`).test(text))
}

/** Every text node under the selector that has letters and is not a single initial. */
const textNodes = (page: Page, selector: string): Promise<string[]> =>
  page.evaluate((sel) => {
    const out: string[] = []
    for (const root of document.querySelectorAll(sel)) {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let n = walk.nextNode(); n !== null; n = walk.nextNode()) {
        const text = (n.textContent ?? '').trim()
        const parent = n.parentElement
        if (text.replace(/[^\p{L}]/gu, '').length < 2 || parent === null) continue
        // the site title is the operator's, and a key name is not a sentence
        if (parent.closest('h1, kbd, .app-unread, .count, .todo-dot') !== null) continue
        if ((parent.getBoundingClientRect().width || 0) === 0) continue
        out.push(text)
      }
    }
    return out
  }, selector)

test.describe('the sign-in page in French', () => {
  test('is French, and says a wrong password in French with the hint', async ({ page }) => {
    await signIn(page, 'fr-CA', 'wrong')
    await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible()
    await expect(page.getByLabel('Adresse courriel')).toBeVisible()
    await expect(page.getByLabel('Mot de passe')).toBeVisible()
    await expect(page.getByText('Connectez-vous à votre boîte aux lettres')).toBeVisible()
    await expect(page.getByText('Garder ma session ouverte sur cet appareil')).toBeVisible()
    const alert = page.getByRole('alert')
    await expect(alert).toContainText('Nom d’utilisateur ou mot de passe incorrect.')
    await expect(alert).toContainText('Vérifiez votre mot de passe.')
    expect(await englishLeft(page, 'body')).toEqual([])
  })

  test('is pseudo-localized with ?lang=en-XA', async ({ page }) => {
    await page.goto('/webmail/?lang=en-XA')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
    await expect(page.locator('button[type=submit]')).toHaveText(/^\[.*\]$/)
    const nodes = await textNodes(page, 'main.login')
    expect(nodes.length).toBeGreaterThan(3)
    expect(nodes.filter((t) => !/^\[.*\]$/.test(t))).toEqual([])
  })
})

test.describe('the shell in French', () => {
  test('shows the rail, the top bar, the folders and the quota in French', async ({ page, isMobile }) => {
    await signIn(page, 'fr-CA')
    await ready(page)
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    await expect(page.getByRole('navigation', { name: 'Applications' })).toBeAttached()
    await expect(page.getByRole('tab', { name: /^Courriel/ })).toBeAttached()
    await expect(page.getByRole('searchbox', { name: 'Rechercher dans les courriels' })).toBeAttached()
    if (!isMobile) {
      await expect(page.getByRole('button', { name: 'Paramètres' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Raccourcis clavier' })).toBeVisible()
    }
    if (isMobile) await page.getByRole('button', { name: 'Dossiers' }).click()
    await expect(page.getByRole('button', { name: 'Rédiger' }).first()).toBeVisible()
    await expect(page.locator('[data-role=inbox]')).toContainText('Boîte de réception')
    await expect(page.locator('[data-role=drafts]')).toContainText('Brouillons')
    await expect(page.locator('[data-role=sent]')).toContainText('Envoyés')
    await expect(page.locator('[data-role=trash]')).toContainText('Corbeille')
    await expect(page.getByRole('button', { name: 'Nouveau dossier' })).toBeVisible()
    expect(await englishLeft(page, chrome)).toEqual([])
  })

  test('names the Inbox in the tab title while another folder is open', async ({ page, isMobile }) => {
    await signIn(page, 'fr-CA')
    await ready(page)
    if (isMobile) await page.getByRole('button', { name: 'Dossiers' }).click()
    await page.locator('[data-role=sent] .folder-link').click()
    await expect(page).toHaveTitle(/^Boîte de réception \(\d+\) – /)
  })

  test('the account menu is French', async ({ page }) => {
    await signIn(page, 'fr-CA')
    await ready(page)
    await page.locator('button.account').click()
    const menu = page.getByRole('menu')
    await expect(menu.getByRole('menuitem', { name: 'Paramètres' })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Raccourcis clavier' })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Apparence' })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Se déconnecter' })).toBeVisible()
    expect(await englishLeft(page, '.ctx-menu')).toEqual([])
  })

  test('the rail menu opens, links and copies in French', async ({ page, isMobile }) => {
    test.skip(isMobile, 'a right click on the rail is a desktop gesture')
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await signIn(page, 'fr-CA')
    await ready(page)
    await page.getByRole('tab', { name: /^Courriel/ }).click({ button: 'right' })
    const menu = page.getByRole('menu', { name: 'Courriel' })
    await expect(menu.getByRole('menuitem', { name: 'Ouvrir Courriel' })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Ouvrir dans un nouvel onglet' })).toBeVisible()
    await menu.getByRole('menuitem', { name: 'Copier le lien' }).click()
    await expect(page.getByRole('status')).toContainText('Lien copié')
  })

  test('the shortcut help names the keys the French keyboard shows', async ({ page }) => {
    await signIn(page, 'fr-CA')
    await ready(page)
    await page.keyboard.press('?')
    const help = page.getByRole('dialog', { name: 'Raccourcis clavier' })
    await expect(help).toBeVisible()
    await expect(help).toContainText('Échap')
    await expect(help).toContainText('Entrée')
    await expect(help).toContainText('Maj+I')
    await expect(help).toContainText('Ctrl+Entrée')
    await expect(help).toContainText('Conversation suivante')
    await expect(help).toContainText('Rédiger')
    await expect(help.getByRole('cell', { name: 'j', exact: true })).toBeVisible()
    const text = await help.textContent()
    for (const word of ['Esc', 'Enter', 'Shift', 'Next conversation', 'Compose', 'Undo'])
      expect(text, word).not.toMatch(new RegExp(`\\b${word}\\b`))
    await page.keyboard.press('Escape')
    await expect(help).toBeHidden()
  })

  test('the move dialog finds a folder without its accents', async ({ page }) => {
    await signIn(page, 'fr-CA')
    await ready(page)
    await page.keyboard.press('j')
    await page.keyboard.press('m')
    const dialog = page.getByRole('dialog', { name: 'Déplacer vers un dossier' })
    await expect(dialog.getByRole('searchbox', { name: 'Dossier' })).toBeVisible()
    await dialog.getByPlaceholder('Nom du dossier').fill('corb')
    await expect(dialog.getByRole('button')).toHaveText(['Corbeille'])
    await page.keyboard.press('Enter')
    await expect(page.getByRole('status')).toBeVisible()
  })

  test('creates and deletes a folder through French dialogs', async ({ page, isMobile }) => {
    await signIn(page, 'fr-CA')
    await ready(page)
    if (isMobile) await page.getByRole('button', { name: 'Dossiers' }).click()
    await page.getByRole('button', { name: 'Nouveau dossier' }).click()
    const ask = page.getByRole('dialog', { name: 'Nom du nouveau dossier' })
    await expect(ask).toBeVisible()
    await expect(ask.getByRole('button', { name: 'Créer' })).toBeDisabled()
    await answerText(page, 'Projets', 'Créer')
    const folder = page.locator('[data-mailbox=Projets]')
    await expect(folder).toBeVisible()
    await folder.hover()
    await page.getByRole('button', { name: 'Supprimer le dossier «\u00a0Projets\u00a0»' }).click()
    const sure = page.getByRole('dialog', { name: 'Supprimer le dossier «\u00a0Projets\u00a0»?' })
    await expect(sure).toBeVisible()
    await expect(sure.getByRole('button', { name: 'Annuler' })).toBeVisible()
    await answerConfirm(page, 'Supprimer')
    await expect(folder).toHaveCount(0)
  })

  test('the upload tray and the name conflict are French', async ({ page, isMobile }) => {
    test.skip(isMobile, 'the desktop files list carries the file input')
    await signIn(page, 'fr-CA')
    await ready(page)
    await page.goto('/webmail/?lang=fr-CA#/files')
    const input = page.locator('.files-list input[type=file]')
    const file = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('bonjour') }
    await input.setInputFiles(file)
    const tray = page.getByRole('region', { name: 'Téléversements' })
    await expect(tray).toContainText('1 fichier téléversé')
    await input.setInputFiles(file)
    const conflict = page.getByRole('dialog', { name: 'Un fichier nommé «\u00a0notes.txt\u00a0» existe déjà' })
    await expect(conflict).toBeVisible()
    await expect(conflict).toContainText('Conserver les deux')
    await expect(conflict).toContainText('Remplacer')
    await expect(conflict).toContainText('Ignorer')
    await expect(conflict.getByRole('button', { name: 'Continuer' })).toBeVisible()
    await conflict.getByText('Remplacer').click()
    await expect(conflict.getByText(/L’ancien fichier est/)).toBeVisible()
    await conflict.getByRole('button', { name: 'Continuer' }).click()
    await expect(tray).toContainText('fichier téléversé')
    expect(await englishLeft(page, '.upload-tray')).toEqual([])
  })
})

test.describe('the shell in the pseudo-language', () => {
  test('every text of the shell comes from the catalog', async ({ page, isMobile }) => {
    await signIn(page, 'en-XA')
    await ready(page)
    if (isMobile) await page.getByRole('button', { name: /^\[/ }).first().click()
    const nodes = await textNodes(page, chrome)
    expect(nodes.length).toBeGreaterThan(8)
    expect(nodes.filter((t) => !/^\[.*\]$/.test(t))).toEqual([])
    await page.keyboard.press('Escape')
    await page.keyboard.press('?')
    const help = page.getByRole('dialog')
    await expect(help).toBeVisible()
    const helpNodes = await textNodes(page, 'dialog[open]')
    expect(helpNodes.length).toBeGreaterThan(20)
    expect(helpNodes.filter((t) => !/^\[.*\]$/.test(t))).toEqual([])
  })
})

test.describe('French layout', () => {
  test('fits the width and cuts no button short', async ({ page, isMobile }, info) => {
    const measure = async (name: string): Promise<void> => {
      const m = await page.evaluate(() => {
        const fits = [...document.querySelectorAll<HTMLElement>('button, a.button, [role=tab], label')]
          .filter((b) => b.getBoundingClientRect().width > 0)
          .filter((b) => b.scrollWidth > b.clientWidth + 1)
          .map(
            (b) => `${(b.textContent || b.getAttribute('aria-label') || '').trim()} ${b.scrollWidth}>${b.clientWidth}`,
          )
        const primary = [...document.querySelectorAll<HTMLElement>('.primary, .compose-btn, [role=tab]')]
          .filter((b) => b.getBoundingClientRect().width > 0)
          .map((b) => `${(b.textContent || '').trim()} ${b.clientWidth}px`)
        return {
          scrollWidth: document.documentElement.scrollWidth,
          width: innerWidth,
          clipped: fits,
          primary,
        }
      })
      info.annotations.push({
        type: name,
        description: `page ${m.scrollWidth}px of ${m.width}px; clipped: ${m.clipped.join('; ') || 'none'}; primary: ${m.primary.join(', ')}`,
      })
      expect(m.scrollWidth, `${name} overflows`).toBeLessThanOrEqual(m.width)
      expect(m.clipped, `${name} cuts text short`).toEqual([])
    }
    await page.goto('/webmail/?lang=fr-CA')
    await measure('sign-in')
    await signIn(page, 'fr-CA')
    await ready(page)
    await measure('list')
    if (isMobile) await page.getByRole('button', { name: 'Dossiers' }).click()
    await expect(page.getByRole('button', { name: 'Rédiger' }).first()).toBeVisible()
    await measure('folders')
  })
})
