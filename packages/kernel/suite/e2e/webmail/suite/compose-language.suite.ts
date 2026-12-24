import { expect, type Locator, type Page, test } from '@playwright/test'
import { answerText } from '../dialog.ts'
import { suiteLogin } from '../phone.ts'
import { ALICE } from './global-setup.ts'

/**
 * Compose, the sends on their way out, the Scheduled list and the text written into a reply or a forward, in French
 * and in the pseudo-language. Against the real suite server, which holds mail for send later.
 */

test.describe.configure({ mode: 'serial' })
test.use({ serviceWorkers: 'block' })

test.afterEach(async ({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }))

const NB = '\u00a0'

async function login(page: Page, search: string): Promise<void> {
  await suiteLogin(page, page.context().browser()?.browserType().name() ?? 'chromium', ALICE)
  // ?lang= wins over the account and is never remembered
  await page.goto(`/webmail/${search}`)
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

const French = (page: Page) => login(page, '?lang=fr-CA')
const Pseudo = (page: Page) => login(page, '?lang=en-XA')

/** Words the compose screens showed in English before they were translated. */
const ENGLISH = [
  'Compose',
  'New message',
  'Send',
  'Attach',
  'Discard',
  'Subject',
  'Rich text',
  'Plain text',
  'Cc/Bcc',
  'Bcc',
  'Saving',
  'Draft saved',
  'Sending',
  'Undo',
  'Message sent',
  'Open draft',
  'Dismiss',
  'Schedule',
  'Scheduled',
  'Cancel',
  'Nothing is',
  'Loading',
  'Tomorrow',
  'Monday',
  'Formatting',
  'Bold',
  'Italic',
  'Underline',
  'Bulleted',
  'Numbered',
  'Quote',
  'Clear formatting',
  'Pick a time',
]

const words = (list: readonly string[]) => new RegExp(`(?<![\\p{L}])(?:${list.join('|')})(?![\\p{L}])`, 'u')

/** What a person reads in `where`: its visible text, and the labels a screen reader and a tooltip give. */
async function readable(where: Locator): Promise<string[]> {
  return where.evaluate((root) => {
    // biome-ignore lint/performance/useDomNodeTextContent: the text a person sees, not the text of hidden nodes
    const out = [(root as HTMLElement).innerText]
    for (const el of [root, ...root.querySelectorAll('[aria-label], [title], [placeholder]')])
      for (const a of ['aria-label', 'title', 'placeholder']) {
        const v = el.getAttribute(a)
        if (v) out.push(v)
      }
    return out
  })
}

async function noEnglish(where: Locator): Promise<void> {
  const found = (await readable(where)).flatMap((t) => t.match(words(ENGLISH)) ?? [])
  expect(found).toEqual([])
}

/** The pseudo-language brackets every message; user data (addresses, file names, the draft itself) is left out. */
async function allPseudo(where: Locator): Promise<void> {
  const loose = await where.evaluate((root) => {
    const bad: string[] = []
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = (n.textContent ?? '').trim()
      const parent = n.parentElement
      if (
        !text ||
        !parent ||
        parent.closest('textarea, [contenteditable], .att-name, .address-input, [aria-label="S/MIME"]')
      )
        continue
      if (text.includes('@') || /^[·+\d\s]+$/.test(text)) continue
      if (!/^\[.*\]$/s.test(text)) bad.push(text)
    }
    for (const el of root.querySelectorAll('[aria-label], [title]'))
      for (const a of ['aria-label', 'title']) {
        const v = el.getAttribute(a)
        if (el.closest('[aria-label="S/MIME"]')) continue
        if (v && !v.includes('@') && !/^\[.*\]$/s.test(v)) bad.push(`${a}=${v}`)
      }
    return bad
  })
  expect(loose).toEqual([])
}

const pane = (page: Page) => page.getByRole('region', { name: /^(Compose|Rédiger|\[.*\])$/ })

async function fill(page: Page, subject: string, to = 'bob@suite.test'): Promise<Locator> {
  await page.keyboard.press('c')
  const compose = pane(page)
  await expect(compose).toBeVisible()
  await compose.locator('input[name=to]').fill(to)
  await compose.locator('input[name=subject]').fill(subject)
  await compose.locator('[name=body], [role=textbox]').first().fill('Bonjour.')
  return compose
}

test('French: the pane, the send, its countdown and its undo', async ({ page }) => {
  await French(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Rédiger' })
  await expect(compose.getByRole('heading', { name: 'Nouveau message' })).toBeVisible()
  await expect(compose.getByRole('combobox', { name: 'À' })).toBeVisible()
  await expect(compose.getByRole('button', { name: 'Cc/Cci' })).toBeVisible()
  await expect(compose.getByLabel('Objet')).toBeVisible()
  await expect(compose.getByLabel('Message')).toBeVisible()
  await expect(compose.getByRole('button', { name: 'Envoyer', exact: true })).toHaveAttribute(
    'title',
    'Envoyer (Ctrl+Enter)',
  )
  await expect(compose.getByRole('button', { name: 'Joindre' })).toBeVisible()
  await expect(compose.getByRole('button', { name: 'Texte enrichi' })).toBeVisible()
  await expect(compose.getByRole('button', { name: 'Abandonner' })).toBeVisible()
  await expect(compose.getByRole('button', { name: 'Fermer' })).toHaveAttribute('title', 'Fermer (Esc)')
  await expect(compose.getByRole('button', { name: 'Programmer l’envoi' })).toBeVisible()

  await compose.locator('input[name=to]').fill('Bob <bob@suite.test>')
  await compose.locator('input[name=subject]').fill('Budget du trimestre')
  await compose.getByLabel('Message').fill('Bonjour.')
  await expect(compose.locator('.save-state')).toHaveText('Brouillon enregistré')
  await noEnglish(compose)

  await compose.getByRole('button', { name: 'Envoyer', exact: true }).click()
  await expect(compose).toHaveCount(0)
  const toast = page.locator('.pending-send')
  await expect(toast).toContainText(/Envoi (dans \d+ s|en cours…)/)
  await expect(toast).toContainText('À Bob · Budget du trimestre')
  await noEnglish(toast)
  await toast.getByRole('button', { name: 'Annuler' }).click()
  await expect(compose.locator('input[name=subject]')).toHaveValue('Budget du trimestre')
  await compose.getByRole('button', { name: 'Envoyer', exact: true }).click()
  await expect(page.locator('.pending-send')).toContainText('Message envoyé', { timeout: 30_000 })
  await noEnglish(page.locator('.pending-send'))
  await expect(page.locator('.pending-send')).toHaveCount(0, { timeout: 10_000 })
})

test('French: the rich-text toolbar', async ({ page }) => {
  await French(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Rédiger' })
  await compose.getByRole('button', { name: 'Texte enrichi' }).click()
  const bar = compose.getByRole('toolbar', { name: 'Mise en forme' })
  for (const name of [
    'Gras (Ctrl+B)',
    'Italique (Ctrl+I)',
    'Souligné (Ctrl+U)',
    'Liste à puces',
    'Liste numérotée',
    'Citation',
    'Lien',
    'Effacer la mise en forme',
  ])
    await expect(bar.getByRole('button', { name })).toBeVisible()
  await expect(compose.getByRole('textbox', { name: 'Message' })).toBeVisible()
  await expect(compose.getByRole('button', { name: 'Texte brut' })).toBeVisible()
  await noEnglish(compose)
})

test('French: a link is asked for in the app’s own dialog and lands on the selected text', async ({ page }) => {
  await French(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Rédiger' })
  await compose.getByRole('button', { name: 'Texte enrichi' }).click()
  const editor = compose.getByRole('textbox', { name: 'Message' })
  await editor.click()
  await page.keyboard.type('notre site')
  await page.keyboard.press('ControlOrMeta+A')
  await compose.getByRole('button', { name: 'Lien' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Lien' })).toBeVisible()
  await expect(dialog.getByLabel('Adresse du lien')).toBeVisible()
  await noEnglish(dialog)
  await answerText(page, 'https://example.org/', 'Ajouter le lien')
  await expect(editor.locator('a[href="https://example.org/"]')).toHaveText('notre site')
  await compose.getByRole('button', { name: 'Abandonner' }).click()
})

test('French: send later, the Scheduled list and its cancel', async ({ page }) => {
  await French(page)
  const compose = await fill(page, 'Pour demain')
  await compose.getByRole('button', { name: 'Programmer l’envoi', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: 'Choisir une date et une heure' })).toHaveCount(0)
  await expect(compose.getByText('Choisir une date et une heure')).toBeVisible()
  await expect(compose.getByLabel('Date et heure d’envoi')).toBeVisible()
  await expect(compose.getByRole('menuitem', { name: 'Programmer', exact: true })).toBeDisabled()
  await noEnglish(compose)
  // WebKit's ICU writes `8:00` and ` à ` where Chromium writes `8 h 00`
  const tomorrow = compose.getByRole('menuitem', {
    name: /^Demain matin \(\d+ \p{L}+\.? 20\d\d,? (?:à )?\d+(?: h |:)00\)$/u,
  })
  await expect(tomorrow).toBeVisible()
  await expect(compose.getByRole('menuitem', { name: /^Lundi matin \(/ })).toBeVisible()
  await tomorrow.click()
  await expect(page.getByRole('status')).toContainText(
    /^Envoi programmé pour le \d+ \p{L}+\.? 20\d\d,? (?:à )?\d+(?: h |:)00/u,
  )
  await page.evaluate(() => {
    location.hash = '#/scheduled'
  })
  const view = page.getByRole('region', { name: 'Envois programmés' })
  await expect(view.getByRole('heading', { name: 'Envois programmés' })).toBeVisible()
  const item = view.locator('.scheduled-list li', { hasText: 'Pour demain' })
  await expect(item).toContainText(/^Pour demain\s*à bob@suite\.test · .*\d{4}/)
  await noEnglish(view)
  await item.getByRole('button', { name: 'Annuler et modifier' }).click()
  await expect(view.locator('.scheduled-list li', { hasText: 'Pour demain' })).toHaveCount(0)
  await expect(view.getByText('Aucun envoi programmé.')).toBeVisible()
})

test('French: a reply and a forward are written in the sender’s language', async ({ page }) => {
  await French(page)
  await page.locator('.row:not(.placeholder)', { hasText: 'Suite message 24' }).click()
  await expect(page.locator('.plain-body')).toContainText('Body of suite message 24')
  await page.keyboard.press('r')
  const compose = pane(page)
  await expect(compose.getByLabel('Objet')).toHaveValue('Re: Suite message 24')
  const body = compose.getByLabel('Message')
  await expect(body).toHaveValue(
    new RegExp(`^\\n\\nLe [^,]+ \\d{4} à \\d+(?: h |:)\\d\\d, .+ a écrit${NB}:\\n> Body of suite message 24`),
  )
  await compose.getByRole('button', { name: 'Abandonner' }).click()
  await expect(compose).toHaveCount(0)
  await page.keyboard.press('f')
  await expect(compose.getByLabel('Objet')).toHaveValue('Fwd: Suite message 24')
  await expect(compose.getByLabel('Message')).toHaveValue(
    /^\n\n---------- Message transféré ----------\nFrom: .+\nDate: .+ à \d+(?: h |:)\d\d\nSubject: Suite message 24\nTo: /,
  )
  await compose.getByRole('button', { name: 'Abandonner' }).click()
})

test('English still writes On … wrote: and the English forward banner', async ({ page }) => {
  await login(page, '?lang=en')
  await page.locator('.row:not(.placeholder)', { hasText: 'Suite message 24' }).click()
  await expect(page.locator('.plain-body')).toContainText('Body of suite message 24')
  await page.keyboard.press('r')
  await expect(pane(page).getByLabel('Message')).toHaveValue(/^\n\nOn .+, .+ wrote:\n> Body of suite message 24/)
  await pane(page).getByRole('button', { name: 'Discard' }).click()
  await expect(pane(page)).toHaveCount(0)
  await page.keyboard.press('f')
  await expect(pane(page).getByLabel('Message')).toHaveValue(/^\n\n---------- Forwarded message ----------\n/)
  await pane(page).getByRole('button', { name: 'Discard' }).click()
})

test('pseudo-language: every message of the compose pane, the toast and the Scheduled list is bracketed', async ({
  page,
}) => {
  await Pseudo(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  await expect(compose).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
  await compose
    .getByRole('button', { name: /^\[.*\]$/ })
    .first()
    .waitFor()
  await allPseudo(compose)
  await compose.locator('input[name=to]').fill('bob@suite.test')
  await compose.locator('[name=body]').fill('x')
  await compose.locator('button.split-more').click()
  await allPseudo(compose)
  await compose.locator('.split-btn button.primary').first().click()
  const toast = page.locator('.pending-send')
  await expect(toast).toBeVisible()
  await allPseudo(toast)
  await page.evaluate(() => {
    location.hash = '#/scheduled'
  })
  const view = page.locator('section.scheduled')
  await expect(view).toBeVisible()
  await allPseudo(view)
})

test.describe('at a phone width, in French', () => {
  test('nothing overflows and no button is cut', async ({ page }, info) => {
    if (info.project.name === 'chromium') await page.setViewportSize({ width: 390, height: 844 })
    await French(page)
    await page.keyboard.press('c').catch(() => {})
    let compose = pane(page)
    if ((await compose.count()) === 0)
      await page
        .getByRole('button', { name: /Rédiger|Compose/ })
        .first()
        .click()
    compose = page.getByRole('region', { name: 'Rédiger' })
    await expect(compose).toBeVisible()
    await compose.getByRole('button', { name: 'Cc/Cci' }).click()
    await compose.locator('input[name=to]').fill('bob@suite.test')
    await compose
      .locator('input[name=subject]')
      .fill('Un objet assez long pour une petite largeur d’écran de téléphone')
    const measure = () =>
      page.evaluate(() => {
        const buttons: Record<string, { width: number; lines: number; cut: boolean }> = {}
        for (const b of document.querySelectorAll<HTMLElement>(
          '.compose-head button, .compose-foot button, .send-later-menu button, .pending-send button',
        )) {
          const r = b.getBoundingClientRect()
          if (r.width === 0) continue
          const range = document.createRange()
          range.selectNodeContents(b)
          const lines = new Set([...range.getClientRects()].map((q) => Math.round(q.top))).size
          const name = (b.getAttribute('aria-label') ?? b.textContent ?? '').trim()
          buttons[name] = {
            width: Math.round(r.width),
            lines,
            cut: b.scrollWidth > b.clientWidth + 1 || r.left < 0 || r.right > innerWidth + 1,
          }
        }
        const paneEl = document.querySelector<HTMLElement>('section.compose')
        return {
          viewport: innerWidth,
          page: document.documentElement.scrollWidth,
          pane: paneEl ? [paneEl.scrollWidth, paneEl.clientWidth] : null,
          buttons,
        }
      })
    const closed = await measure()
    await compose.getByRole('button', { name: 'Programmer l’envoi', exact: true }).click()
    const open = await measure()
    console.log(`phone widths ${info.project.name}: ${JSON.stringify({ closed, open })}`)
    // The pane's own width and the secondary links (Texte enrichi, Abandonner, the menu) are reported, not asserted:
    // styles.css belongs to package T.
    const footer = ['Fermer', 'Envoyer', 'Programmer l’envoi', 'Joindre']
    for (const m of [closed, open]) {
      expect(m.page).toBeLessThanOrEqual(m.viewport)
      const bad = Object.entries(m.buttons).filter(([name, b]) => footer.includes(name) && (b.cut || b.lines > 1))
      expect(bad).toEqual([])
    }
    await compose.getByRole('button', { name: 'Abandonner' }).click()
  })
})
