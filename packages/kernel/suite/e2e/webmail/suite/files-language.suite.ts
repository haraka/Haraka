import { expect, type Page, test } from '@playwright/test'
import { ALICE, Api, openFiles, rowNamed, sandbox } from '../files-support.ts'

test.use({ serviceWorkers: 'block' })

const NB = '\u00a0'

/** What the Files screens are made of: the list, the details pane, the sidebar and an open dialog. */
const SCREEN = '.files-list, .files-details, .files-sidebar, dialog[open], .toast'

/** Words the English Files screens print. French uses none of them as a whole word. */
const ENGLISH = [
  'Upload',
  'New folder',
  'Sort by',
  'Download',
  'Move',
  'Copy',
  'Delete',
  'Rename',
  'Details',
  'Modified',
  'Size',
  'Created',
  'Kind',
  'Select',
  'Selected',
  'selected',
  'My files',
  'Trash',
  'Shared',
  'Cancel',
  'Continue',
  'item',
  'items',
  'Undo',
  'Folder',
  'folder',
  'Name',
  'Where',
  'Access',
  'Empty',
  'Drop',
  'Restore',
  'Breadcrumb',
  'Create',
  'Hide',
  'Show',
  'Close',
  'Try again',
  'of',
]

interface Seed {
  readonly box: { id: string; hash: string; name: string }
  readonly data: readonly string[]
}

async function seed(label: string): Promise<Seed> {
  const a = await Api.as(ALICE)
  const box = await sandbox(a, label)
  const invoices = await a.mkdir(box.id, 'Invoices')
  await a.put(box.id, 'report.pdf', Api.bytes(2_201_344), 'application/pdf')
  await a.put(box.id, 'notes.txt', 'hello', 'text/plain')
  await a.put(invoices, 'inner.txt', 'x')
  return { box, data: [box.name, 'Invoices', 'report.pdf', 'notes.txt', 'inner.txt'] }
}

const at = (hash: string, lang: string) => `?lang=${lang}${hash}`

/** Every text a person reads or hears on the Files screens: text nodes, labels and titles. */
async function texts(page: Page): Promise<{ text: string; skip: boolean }[]> {
  return page.locator(SCREEN).evaluateAll((roots) => {
    const out: { text: string; skip: boolean }[] = []
    // dates, sizes and the names of the person's own files are data, not catalog text
    const data = 'time, .files-size, .files-sub, .files-mod, .files-name, .files-detail-head h2, .files-detail dd'
    const note = (text: string, el: Element | null) => {
      const t = text.replace(/\s+/g, ' ').trim()
      // the Undo button of a toast is the shell's text
      const shell = el?.closest('.toast button') != null
      if (t !== '') out.push({ text: t, skip: shell || (el?.closest(data) != null && !t.startsWith('[')) })
    }
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        const el = n.parentElement
        if (el === null || getComputedStyle(el).display === 'none' || el.closest('[hidden]') !== null) continue
        note(n.textContent ?? '', el)
      }
      for (const el of [root, ...root.querySelectorAll('[aria-label], [title], [placeholder]')])
        for (const attr of ['aria-label', 'title', 'placeholder'])
          if (el.hasAttribute(attr)) note(el.getAttribute(attr) ?? '', el.closest('.files-name') ? el : null)
    }
    return out
  })
}

async function expectNoEnglish(page: Page, data: readonly string[], where: string): Promise<void> {
  const found: string[] = []
  const word = new RegExp(`(?<![\\p{L}])(?:${ENGLISH.join('|')})(?![\\p{L}])`, 'u')
  for (const { text, skip } of await texts(page)) {
    if (skip) continue
    let rest = text
    for (const d of data) rest = rest.replaceAll(d, ' ')
    if (word.test(rest)) found.push(text)
  }
  expect(found, `${where}: English left on the screen`).toEqual([])
}

async function expectPseudo(page: Page, data: readonly string[], where: string): Promise<void> {
  const plain: string[] = []
  for (const { text, skip } of await texts(page)) {
    if (skip) continue
    let rest = text
    for (const d of data) rest = rest.replaceAll(d, ' ')
    if (!/\p{L}/u.test(rest)) continue
    if (!text.startsWith('[')) plain.push(text)
  }
  expect(plain, `${where}: text that skips the catalog`).toEqual([])
}

test.describe('fr-CA', () => {
  test.skip(({ isMobile }) => isMobile, 'the desktop layout; the phone test below covers phones')

  test('the Files screens, menus, dialogs, errors and toasts speak French and keep no English', async ({
    page,
    browserName,
  }) => {
    const { box, data } = await seed('fr smoke')
    await openFiles(page, browserName, at(box.hash, 'fr-CA'))
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    // list, toolbar, sort header and the sidebar
    await expect(page.getByRole('button', { name: 'Téléverser' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Nouveau dossier' })).toBeVisible()
    await expect(page.getByRole('button', { name: `Trier selon la colonne «${NB}Nom${NB}»` })).toBeVisible()
    await expect(page.getByRole('navigation', { name: 'Fil d’Ariane' })).toContainText(box.name)
    await expect(page.locator('.files-sidebar').getByRole('button', { name: 'Mes fichiers' })).toBeVisible()
    await expect(page.locator('.files-sidebar').getByRole('button', { name: 'Corbeille' })).toBeVisible()
    await expect(rowNamed(page, 'report.pdf')).toHaveAttribute(
      'aria-label',
      new RegExp(`^report\\.pdf, Document PDF, 2,1${NB}Mo, modification${NB}: `),
    )
    await expect(page.locator('.count-pill')).toHaveText('1 à 3 sur 3')
    await expectNoEnglish(page, data, 'list')

    // the selection bar and the details pane
    await rowNamed(page, 'report.pdf').click()
    await expect(page.locator('.sel-count')).toHaveText('1 sélectionné')
    await expect(page.getByRole('toolbar', { name: 'Sélection' })).toBeVisible()
    await page.getByRole('button', { name: 'Afficher les détails' }).click()
    const details = page.locator('.files-details')
    await expect(details.getByText('Taille')).toBeVisible()
    await expect(details).toContainText(`2,1${NB}Mo (2${NB}201${NB}344 octets)`)
    await expect(details.getByRole('button', { name: 'Télécharger' })).toBeVisible()
    await expectNoEnglish(page, data, 'details')

    // the menus
    await page.getByRole('button', { name: 'Actions' }).click()
    await expect(page.getByRole('menuitemcheckbox', { name: 'Volet des détails' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Tout sélectionner' })).toBeVisible()
    await expectNoEnglish(page, data, 'the Actions menu')
    await page.keyboard.press('Escape')
    await rowNamed(page, 'report.pdf').click({ button: 'right' })
    await expect(page.getByRole('menuitem', { name: 'Ouvrir dans un nouvel onglet' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Déplacer vers…' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Faire une copie' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Supprimer' })).toBeVisible()
    await page.getByRole('menuitem', { name: 'Déplacer vers…' }).click()

    // the move picker, then a move with its toast
    const picker = page.getByRole('dialog', { name: 'Déplacer l’élément vers…' })
    await expect(picker).toBeVisible()
    await expect(picker.getByRole('button', { name: 'Déplacer ici' })).toBeVisible()
    await expect(picker.getByRole('list', { name: 'Dossiers' })).toBeVisible()
    await expectNoEnglish(page, data, 'the move picker')
    await picker.getByRole('button', { name: 'Invoices' }).click()
    await picker.getByRole('button', { name: 'Déplacer ici' }).click()
    await expect(page.locator('.toast')).toHaveText(
      new RegExp(`^Élément «${NB}report\\.pdf${NB}» déplacé vers «${NB}Invoices${NB}»`),
    )
    await expectNoEnglish(page, data, 'the move toast')

    // errors under the new folder field: a taken name, a name the server would refuse
    await page.getByRole('button', { name: 'Nouveau dossier' }).click()
    const field = page.getByRole('textbox', { name: 'Nom du dossier' })
    await expect(field).toHaveValue('Dossier sans titre')
    await field.fill('Invoices')
    await field.press('Enter')
    await expect(page.getByRole('alert')).toHaveText(`Un fichier nommé «${NB}Invoices${NB}» existe déjà ici.`)
    await field.fill('a/b')
    await field.press('Enter')
    await expect(page.getByRole('alert')).toHaveText(`Un nom ne peut pas contenir «${NB}/${NB}».`)
    await field.press('Escape')

    // delete, the Trash and the dialogs of the Trash
    await rowNamed(page, 'notes.txt').click()
    await page.keyboard.press('#')
    await expect(page.locator('.toast')).toContainText(`Élément «${NB}notes.txt${NB}» mis à la corbeille`)
    await page.locator('.files-sidebar').getByRole('button', { name: 'Corbeille' }).click()
    await expect(page.getByRole('navigation', { name: 'Fil d’Ariane' })).toContainText('Corbeille')
    await expect(rowNamed(page, 'notes.txt')).toBeVisible()
    await page.getByRole('button', { name: 'Actions' }).click()
    await page.getByRole('menuitem', { name: 'Vider la corbeille' }).click()
    const empty = page.getByRole('dialog', { name: 'Vider la corbeille?' })
    await expect(empty).toContainText(
      'Supprimer définitivement l’élément de la corbeille? Il ne pourra pas être restauré.',
    )
    await expectNoEnglish(page, data, 'the empty-Trash dialog')
    await empty.getByRole('button', { name: 'Annuler' }).click()
    await rowNamed(page, 'notes.txt').click()
    await page.keyboard.press('#')
    const destroy = page.getByRole('dialog', { name: `Supprimer «${NB}notes.txt${NB}»?` })
    await expect(destroy).toBeVisible()
    await expect(destroy.getByRole('button', { name: 'Supprimer' })).toBeVisible()
  })
})

test.describe('a language chosen in Settings', () => {
  test.skip(({ isMobile }) => isMobile, 'the desktop layout; the phone test below covers phones')

  test('applies to a Files screen that is already loaded', async ({ page, browserName }) => {
    const { box } = await seed('switch')
    await openFiles(page, browserName, box.hash)
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' })
    await expect(crumbs).toContainText('My files')
    try {
      await page.goto('/webmail/#/settings/appearance')
      await page.getByLabel('Language').selectOption('fr-CA')
      await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
      await page.goto(`/webmail/${box.hash}`)
      await expect(page.getByRole('navigation', { name: 'Fil d’Ariane' })).toContainText('Mes fichiers')
    } finally {
      await page.goto('/webmail/#/settings/appearance')
      await page.locator('select[name=language]').selectOption('')
      await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    }
  })
})

test.describe('en-XA', () => {
  test.skip(({ isMobile }) => isMobile, 'the desktop layout; the phone test below covers phones')

  test('every text of the Files screens comes from the catalog', async ({ page, browserName }) => {
    const { box, data } = await seed('pseudo')
    await openFiles(page, browserName, at(box.hash, 'en-XA'))
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
    await expectPseudo(page, data, 'list')
    const report = page.locator('.files-row', { hasText: 'report.pdf' })
    await report.click()
    await page.locator('.files-info').click()
    await expect(page.locator('.files-detail')).toBeVisible()
    await expectPseudo(page, data, 'selection and details')
    await report.click({ button: 'right' })
    await expectPseudo(page, data, 'a row menu')
    await page.keyboard.press('Escape')
    await page.locator('.files-selbar .push-right').click()
    await page.locator('.files-newfolder').click()
    await page.locator('.new-folder-row input').fill('a/b')
    await page.locator('.new-folder-row input').press('Enter')
    await expect(page.locator('.new-folder-row .error')).toBeVisible()
    await expectPseudo(page, [...data, 'a/b'], 'a refused name')
  })
})

test.describe('fr-CA on a phone', () => {
  test.use({ hasTouch: true })

  test('the screens fit a phone in French and no primary button is cut', async ({
    page,
    browserName,
    isMobile,
  }, info) => {
    if (!isMobile) await page.setViewportSize({ width: 393, height: 852 })
    const { box, data } = await seed('fr phone')
    await openFiles(page, browserName, at(box.hash, 'fr-CA'))
    const measures: Record<string, number> = {}
    const fits = async (name: string): Promise<void> => {
      const m = await page.evaluate(() => {
        const cut = [...document.querySelectorAll<HTMLElement>('button, .tool-label, dialog h2, .empty-title')]
          .filter((el) => el.checkVisibility() && el.clientWidth > 1 && el.scrollWidth > el.clientWidth + 1)
          .map((el) => `${el.textContent?.trim().slice(0, 40)} (${el.clientWidth}<${el.scrollWidth})`)
        return { scrollWidth: document.documentElement.scrollWidth, width: innerWidth, cut }
      })
      measures[name] = m.scrollWidth
      expect(m.scrollWidth, `${name}: wider than the screen`).toBeLessThanOrEqual(m.width)
      expect(m.cut, `${name}: text cut off`).toEqual([])
    }
    await expectNoEnglish(page, data, 'phone list')
    await fits('list')
    await rowNamed(page, 'report.pdf').getByRole('button', { name: 'Autres actions' }).click()
    await fits('row menu')
    await page.keyboard.press('Escape')
    await rowNamed(page, 'report.pdf').tap()
    const details = page.locator('.files-details')
    await expect(details.getByRole('button', { name: 'Télécharger' })).toBeVisible()
    await fits('details')
    for (const name of ['Télécharger', 'Renommer', 'Déplacer vers…', 'Supprimer']) {
      const box = await details.getByRole('button', { name }).boundingBox()
      measures[name] = Math.round(box?.width ?? 0)
    }
    info.annotations.push({ type: 'widths', description: JSON.stringify(measures) })
    await details.getByRole('button', { name: 'Déplacer vers…' }).click()
    await expect(page.getByRole('dialog', { name: 'Déplacer l’élément vers…' })).toBeVisible()
    await fits('move picker')
    await expectNoEnglish(page, data, 'phone move picker')
  })
})
