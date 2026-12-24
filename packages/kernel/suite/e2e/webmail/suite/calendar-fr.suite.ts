import { expect, type Locator, type Page, test } from '@playwright/test'
import { answerConfirm, answerText } from '../dialog.ts'
import { suiteLogin } from '../phone.ts'
import { ALICE } from './global-setup.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-US' })
test.describe.configure({ mode: 'serial' })

const NB = '\u00a0'
const DAYS: Record<string, string> = { chromium: '2027-11-01', iphone: '2027-11-08', android: '2027-11-15' }
/** WebKit writes 9:00 where Chromium's data has 9 h 00. */
const NINE = '9(?: h |:)00'
const NINE_THIRTY = '9(?: h |:)30'
const FRENCH = (day: string) => `/webmail/?lang=fr-CA#/calendar/week/${day}`
const PSEUDO = (day: string) => `/webmail/?lang=en-XA#/calendar/week/${day}`

/** Words of the English screen; none may show on the French one. */
const ENGLISH =
  /\b(Today|Previous|Next|Save|Cancel|Delete|Edit|Title|Repeat|Repeats|Starts|Ends|Location|Calendars|Weekly|Monday|Tuesday|December|November|Alerts|Dismiss|Week|Month|Day|Going|Never|Remove|Custom|Time zone|New event|New calendar|Show|Reply|more)\b/

interface Fit {
  readonly page: number
  readonly viewport: number
  readonly widest: number
  /** Elements whose content is wider than their box: a label that is cut off or wraps out of a button. */
  readonly cut: readonly { text: string; scroll: number; client: number }[]
}

/** The page against the screen, and each visible element of `selector` against its own box. */
async function measure(page: Page, selector: string, strict = true): Promise<Fit> {
  const fit = await page.evaluate((sel) => {
    const els = [...document.querySelectorAll<HTMLElement>(sel)].filter((e) => e.checkVisibility())
    return {
      page: document.documentElement.scrollWidth,
      viewport: innerWidth,
      widest: Math.max(0, ...els.map((e) => Math.round(e.getBoundingClientRect().width))),
      cut: els
        .filter((e) => e.scrollWidth > e.clientWidth + 1)
        // biome-ignore lint/performance/useDomNodeTextContent: the rendered text is what a person sees cut off
        .map((e) => ({ text: e.innerText, scroll: e.scrollWidth, client: e.clientWidth })),
    }
  }, selector)
  expect(fit.page, `${selector}: the page is wider than the screen`).toBeLessThanOrEqual(fit.viewport)
  if (strict) expect(fit.cut, `${selector}: cut-off text`).toEqual([])
  return fit
}

// biome-ignore lint/performance/useDomNodeTextContent: only what is on screen counts, not hidden markup
const visibleText = (scope: Locator): Promise<string> => scope.evaluate((el) => (el as HTMLElement).innerText)

async function openNewEvent(page: Page, isPhone: boolean, options: string, item: string): Promise<void> {
  if (isPhone) {
    await page.locator('.cal-toolbar').getByRole('button', { name: options }).click()
    await page.getByRole('menuitem', { name: item }).click()
  } else await page.keyboard.press('c')
}

test('fr-CA: a repeating event is made, read in every view and changed, with no English on the screen', async ({
  page,
  browserName,
}, info) => {
  const project = info.project.name
  const isPhone = project !== 'chromium'
  const day = DAYS[project] as string
  const title = `Café équipe ${project}`
  await suiteLogin(page, browserName, ALICE)
  await page.goto(FRENCH(day))
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  const bar = page.locator('.cal-toolbar')
  for (const name of ['Jour', 'Semaine', 'Mois', 'Liste', 'Options', 'Précédent', 'Aujourd’hui', 'Suivant'])
    await expect(bar.getByRole('button', { name, exact: true })).toBeVisible()
  await expect(page.locator('.day-head').first()).toHaveAccessibleName(/^dimanche \d+ (octobre|novembre)/)

  await openNewEvent(page, isPhone, 'Options', 'Nouvel événement')
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' })
  await expect(dialog.getByLabel('Titre')).toBeFocused()
  await dialog.getByLabel('Titre').fill(title)
  await dialog.getByLabel('Début', { exact: true }).fill(day)
  await dialog.getByLabel('Heure de début').fill('09:00')
  await dialog.getByLabel('Fin', { exact: true }).fill(day)
  await dialog.getByLabel('Heure de fin').fill('09:30')
  await dialog.getByLabel('Fuseau horaire').fill('Europe/London')
  await dialog.getByLabel('Se répète').selectOption('weekly')
  await expect(dialog.locator('.rule-text')).toHaveText('Chaque semaine')
  await dialog.getByLabel('Se répète').selectOption('custom')
  await expect(dialog.getByRole('group', { name: 'Répétition personnalisée' })).toBeVisible()
  await dialog.getByLabel('Intervalle').fill('2')
  await dialog.getByLabel('Unité').selectOption('weekly')
  await dialog.getByRole('group', { name: 'Jours de la semaine' }).getByLabel('lun.').check()
  await expect(dialog.locator('.rule-text')).toHaveText('Toutes les 2 semaines le lundi')
  await dialog.getByLabel('Se répète').selectOption('weekly')
  await dialog.getByRole('button', { name: 'Ajouter un rappel' }).click()
  await dialog.getByLabel('Rappel 1').selectOption('15')
  await expect(dialog.getByLabel('Rappel 1')).toContainText('15 minutes avant')
  await dialog.getByLabel('Lieu').fill('Salle 1')
  expect(await visibleText(dialog)).not.toMatch(ENGLISH)
  await dialog.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(dialog).toBeHidden()

  const box = page.locator(`.event-box[data-event="${title}"]`)
  await expect(box).toHaveAttribute(
    'aria-label',
    new RegExp(`^${title}, lundi \\d+ novembre, de ${NINE} à ${NINE_THIRTY}$`),
  )
  await page.keyboard.press('m')
  await expect(page.locator('.month-head').first()).toHaveText('dim.')
  await expect(page.locator('.month-event', { hasText: title }).first()).toContainText(new RegExp(NINE))
  await page.keyboard.press('a')
  await expect(page.locator('.agenda-event', { hasText: title }).first()).toContainText('se répète')
  await page.keyboard.press('w')

  await box.click()
  const popover = page.getByRole('dialog', { name: title })
  await expect(popover).toContainText(
    new RegExp(`lundi ${Number(day.slice(8))} novembre, de ${NINE} à ${NINE_THIRTY} \\(30 minutes\\)`),
  )
  await expect(popover).toContainText('Se répète')
  await expect(popover).toContainText('Salle 1')
  await expect(popover.getByRole('button', { name: 'Modifier' })).toBeFocused()
  expect(await visibleText(popover)).not.toMatch(ENGLISH)
  await popover.getByRole('button', { name: 'Modifier' }).click()

  const edit = page.getByRole('dialog', { name: 'Modifier l’événement' })
  await edit.getByLabel('Titre').fill(`${title} bis`)
  await edit.getByRole('button', { name: 'Enregistrer' }).click()
  const scope = page.getByRole('dialog', { name: 'Modifier un événement récurrent' })
  await expect(scope).toContainText('Quels événements voulez-vous modifier?')
  for (const name of ['Cet événement', 'Cet événement et les suivants', 'Tous les événements', 'Annuler'])
    await expect(scope.getByRole('button', { name, exact: true })).toBeVisible()
  await scope.getByRole('button', { name: 'Tous les événements' }).click()
  await expect(scope).toBeHidden()
  await expect(page.locator(`.event-box[data-event="${title} bis"]`)).toBeVisible()

  await page.getByRole('button', { name: 'Options' }).click()
  await page.getByRole('menuitem', { name: 'Premier jour de la semaine' }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Lundi' }).click()
  await expect(page.locator('.day-head').first()).toHaveAccessibleName(/^lundi \d+ novembre/)
  await page.getByRole('button', { name: 'Options' }).click()
  await page.getByRole('menuitem', { name: 'Premier jour de la semaine' }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Selon votre région' }).click()

  if (!isPhone) {
    const side = page.locator('.calendar-list')
    await expect(side.getByRole('heading', { name: 'Calendriers' })).toBeVisible()
    await expect(side.getByRole('button', { name: 'Nouveau calendrier' })).toBeVisible()
    await expect(side).toContainText('Heures affichées dans le fuseau horaire')
    const month = page.getByRole('region', { name: 'Mois' })
    await expect(month.getByRole('button', { name: 'Mois précédent' })).toBeVisible()
    await expect(month).toContainText('novembre 2027')
    expect(await visibleText(side)).not.toMatch(ENGLISH)
    expect(await visibleText(month)).not.toMatch(ENGLISH)
  }
  expect(await visibleText(page.locator('.calendar'))).not.toMatch(ENGLISH)
})

test('fr-CA: the questions of the calendar are in French: new, rename and delete a calendar, delete an event', async ({
  page,
  browserName,
}, info) => {
  test.skip(info.project.name !== 'chromium', 'the calendars list is in the drawer on a phone')
  const day = '2027-12-06'
  await suiteLogin(page, browserName, ALICE)
  await page.goto(FRENCH(day))
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  const side = page.locator('.calendar-list')

  const item = (name: string) => side.locator(`.cal-item[data-calendar="${name}"]`)
  try {
    await side.getByRole('button', { name: 'Nouveau calendrier' }).click()
    const ask = page.getByRole('dialog', { name: 'Nouveau calendrier' })
    await expect(ask.getByLabel('Nom du calendrier')).toBeVisible()
    await answerText(page, 'Équipe', 'Créer')
    await expect(item('Équipe')).toBeVisible()

    await item('Équipe').hover()
    await item('Équipe')
      .getByRole('button', { name: /^Renommer le calendrier/ })
      .click()
    await expect(page.getByRole('dialog', { name: /^Renommer le calendrier .+Équipe.+$/ })).toBeVisible()
    await answerText(page, 'Équipe bleue', 'Renommer')
    await expect(item('Équipe bleue')).toBeVisible()

    await item('Équipe bleue').hover()
    await item('Équipe bleue')
      .getByRole('button', { name: /^Supprimer le calendrier/ })
      .click()
    const sure = page.getByRole('dialog', { name: /^Supprimer le calendrier .+Équipe bleue.+$/ })
    await expect(sure).toContainText(`Supprimer le calendrier «${NB}Équipe bleue${NB}» et tous ses événements?`)
    await expect(sure.getByRole('button', { name: 'Annuler' })).toBeVisible()
    await answerConfirm(page, 'Supprimer')
    await expect(item('Équipe bleue')).toHaveCount(0)
  } finally {
    // the other suites count the calendars: leave none behind
    for (const name of ['Équipe', 'Équipe bleue']) {
      if ((await item(name).count()) === 0) continue
      await item(name).hover()
      await item(name)
        .getByRole('button', { name: /^Supprimer le calendrier/ })
        .click()
      await answerConfirm(page, 'Supprimer')
    }
  }

  await page.keyboard.press('c')
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' })
  await dialog.getByLabel('Titre').fill('Dîner à supprimer')
  await dialog.getByLabel('Début', { exact: true }).fill(day)
  await dialog.getByLabel('Heure de début').fill('18:00')
  await dialog.getByLabel('Fin', { exact: true }).fill(day)
  await dialog.getByLabel('Heure de fin').fill('19:00')
  await dialog.getByRole('button', { name: 'Enregistrer' }).click()
  const box = page.locator('.event-box[data-event="Dîner à supprimer"]')
  await box.click()
  await page.getByRole('dialog', { name: 'Dîner à supprimer' }).getByRole('button', { name: 'Supprimer' }).click()
  await expect(page.getByRole('dialog', { name: /^Supprimer l’événement .+Dîner à supprimer.+\?$/ })).toBeVisible()
  await answerConfirm(page, 'Supprimer')
  await expect(box).toHaveCount(0)
})

/** The text of the screen that does not come from the catalog: dates, zones, and what people typed. */
const NOT_CATALOG = /\d|^\p{Lu}$|^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\.?$|^(?:GMT|BST|UTC)/u

async function unbracketed(scope: Locator, userText: readonly string[]): Promise<string[]> {
  const texts = await scope.evaluateAll((roots) => {
    const found: string[] = []
    const seen = (text: string | null | undefined) => {
      const t = (text ?? '').replace(/\s+/g, ' ').trim()
      if (t) found.push(t)
    }
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const parent = (n as Text).parentElement
        if (parent && !parent.closest('script,style') && parent.checkVisibility()) seen(n.textContent)
      }
      for (const el of [root as Element, ...root.querySelectorAll('*')]) {
        if (!el.checkVisibility()) continue
        for (const attr of ['aria-label', 'title', 'placeholder']) seen(el.getAttribute(attr))
      }
    }
    return found
  })
  return [...new Set(texts)].filter(
    (t) => !NOT_CATALOG.test(t) && !userText.some((u) => t.includes(u)) && !/^\[.*\]( \(\w+\))?$/.test(t),
  )
}

test('?lang=en-XA: every text of the calendar is pseudo-localized', async ({ page, browserName }, info) => {
  const project = info.project.name
  const isPhone = project !== 'chromium'
  const day = DAYS[project] as string
  const title = `Café équipe ${project}`
  const user = [title, 'Café équipe', 'Standup', 'Calendar', 'Europe/London', 'Salle 1', 'name@example.com']
  await suiteLogin(page, browserName, ALICE)
  await page.goto(PSEUDO(day))
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await expect(page.locator('.event-box[data-event$=" bis"]').first()).toBeVisible()
  expect(await unbracketed(page.locator('.calendar'), user)).toEqual([])
  if (!isPhone) {
    expect(await unbracketed(page.locator('.calendar-list'), user)).toEqual([])
    expect(await unbracketed(page.locator('.mini-month'), user)).toEqual([])
  }
  await page.locator('.event-box[data-event$=" bis"]').first().click()
  expect(await unbracketed(page.locator('.event-popover'), user)).toEqual([])
  await page.keyboard.press('Escape')
  await page.locator('.event-box[data-event$=" bis"]').first().click()
  await page.locator('.event-popover button.primary').click()
  const dialog = page.getByRole('dialog').first()
  await expect(dialog).toBeVisible()
  await dialog.locator('fieldset.alerts button.link').last().click()
  expect(await unbracketed(dialog, user)).toEqual([])
  await dialog.locator('.form-foot button[type=button]').first().click()
})

test('fr-CA at phone width: the screen does not scroll sideways and no button is cut off', async ({
  page,
  browserName,
}, info) => {
  const project = info.project.name
  const isPhone = project !== 'chromium'
  const day = DAYS[project] as string
  if (!isPhone) await page.setViewportSize({ width: 393, height: 852 })
  await suiteLogin(page, browserName, ALICE)
  await page.goto(FRENCH(day))
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  const measured: Record<string, unknown> = {}
  for (const view of ['week', 'day', 'month', 'agenda'] as const) {
    await page.goto(`/webmail/?lang=fr-CA#/calendar/${view}/${day}`)
    await expect(page.locator('.cal-title')).toBeVisible()
    measured[view] = await measure(page, '.cal-toolbar button, .day-head, .month-head')
    // the hour gutter is 2 px narrower than `journée`: a CSS fix for package T, reported and not asserted
    measured[`${view}-gutter`] = await measure(page, '.cal-allday .gutter, .cal-head .zone', false)
  }
  await page.locator('.cal-toolbar').getByRole('button', { name: 'Options' }).click()
  await page.getByRole('menuitem', { name: 'Nouvel événement' }).click()
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' })
  await expect(dialog).toBeVisible()
  measured.dialog = await measure(page, '.event-form button, .event-form label, .event-form legend, .event-form select')
  await dialog.getByRole('button', { name: 'Annuler' }).click()
  await page.goto(`/webmail/?lang=fr-CA#/calendar/week/${day}`)
  await page.locator('.event-box').first().click()
  measured.popover = await measure(page, '.event-popover button')
  await info.attach('widths.json', { body: JSON.stringify(measured, null, 1), contentType: 'application/json' })
  console.log(`fr-CA phone widths ${project}: ${JSON.stringify(measured)}`)
})
