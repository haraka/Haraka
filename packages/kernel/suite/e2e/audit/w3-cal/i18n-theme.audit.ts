import type { Page } from '@playwright/test'
import { assertWcagContrast } from '../../webmail/support.ts'
import { expect, test, unique } from './support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const ready = (page: Page) => expect(page.locator('.calendar[data-status=ready]')).toBeVisible()

/** Mean channel value (0 black, 255 white) of the calendar's own background. */
const brightness = async (page: Page): Promise<number> => {
  const colour = await page.evaluate(() => getComputedStyle(document.body).backgroundColor)
  const [r = 255, g = 255, b = 255] = colour.match(/[\d.]+/g)?.map(Number) ?? []
  return (r + g + b) / 3
}

/** Toolbar buttons are one of the design system's three heights, whichever view and scheme (apps.suite.ts). */
async function toolbarHeights(page: Page): Promise<number[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.cal-toolbar button')]
      .filter((e) => e.checkVisibility())
      .map((e) => Math.round(e.getBoundingClientRect().height)),
  )
}

for (const scheme of ['light', 'dark'] as const) {
  test(`WM-CAL-114: ${scheme}: events, popover, dialog, month, agenda and sidebar keep their contrast and control heights`, async ({
    page,
    open,
    seed,
  }) => {
    const teal = await seed.calendar(unique('Tinted'), { color: '#00838f' })
    const timed = unique('Contrast timed')
    const tinted = unique('Contrast tinted')
    const allDay = unique('Contrast all day')
    await seed.event({
      title: timed,
      start: '2030-05-15T10:00',
      duration: 'PT2H',
      location: 'Room 9',
      description: 'Agenda for the day',
    })
    await seed.event({ title: tinted, start: '2030-05-15T10:30', calendarId: teal })
    await seed.event({ title: allDay, start: '2030-05-15', allDay: true })
    await page.emulateMedia({ colorScheme: scheme })
    await open('#/calendar/week/2030-05-15')
    await ready(page)
    await expect(page.locator(`.event-box[data-event="${timed}"]`)).toBeVisible()
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', /./)

    const surfaces: [string, () => Promise<void>][] = [
      ['week', async () => {}],
      [
        'popover',
        async () => {
          await page.locator(`.event-box[data-event="${timed}"]`).click()
          await expect(page.getByRole('dialog', { name: timed })).toBeVisible()
        },
      ],
      [
        'dialog',
        async () => {
          await page.getByRole('dialog', { name: timed }).getByRole('button', { name: 'Edit' }).click()
          await expect(page.getByRole('dialog', { name: 'Edit event' })).toBeVisible()
        },
      ],
      [
        'month',
        async () => {
          await page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'Cancel' }).click()
          await page.keyboard.press('m')
          await expect(page.locator('.month-event', { hasText: timed })).toBeVisible()
        },
      ],
      [
        'agenda',
        async () => {
          await page.keyboard.press('a')
          await expect(page.locator('.agenda-event', { hasText: timed })).toBeVisible()
        },
      ],
    ]
    expect(await brightness(page), `${scheme}: the page background`).toBeLessThan(scheme === 'dark' ? 60 : 256)
    if (scheme === 'light') expect(await brightness(page)).toBeGreaterThan(200)
    for (const [name, show] of surfaces) {
      await show()
      const heights = await toolbarHeights(page)
      expect(heights.length, `${scheme} ${name}: toolbar buttons`).toBeGreaterThan(5)
      for (const h of heights) expect([28, 32, 36], `${scheme} ${name}: toolbar button height`).toContain(h)
      await assertWcagContrast(page, `${scheme}-${name}`)
    }
  })
}

test('WM-CAL-114: the theme chosen in Settings, not the system one, dresses the calendar too', async ({
  page,
  open,
  seed,
}) => {
  const name = unique('Theme chosen')
  await seed.event({ title: name, start: '2030-05-15T10:00' })
  await page.emulateMedia({ colorScheme: 'light' })
  await open('#/settings')
  await page.getByRole('button', { name: 'Appearance' }).click()
  try {
    await page.getByRole('radio', { name: 'Dark' }).check()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await page.goto('/webmail/#/calendar/week/2030-05-15')
    await ready(page)
    await expect(page.locator(`.event-box[data-event="${name}"]`)).toBeVisible()
    expect(await brightness(page), 'the calendar is dark').toBeLessThan(60)
    await assertWcagContrast(page, 'chosen-dark')
  } finally {
    await page.goto('/webmail/#/settings')
    await page.getByRole('button', { name: 'Appearance' }).click()
    await page.getByRole('radio', { name: 'Match the system' }).check()
  }
})

/** What the screen shows a person, every open layer included. */
// biome-ignore lint/performance/useDomNodeTextContent: only what is on screen counts, not hidden markup
const shown = (page: Page): Promise<string> => page.locator('body').evaluate((el) => (el as HTMLElement).innerText)

/** Words of the English screen that no French text of the calendar uses. */
const ENGLISH =
  /\b(Today|Previous|Next|Save|Cancel|Delete|Edit|Duplicate|Show|Search|more|Repeats|Replies|Accepted|Declined|Rename|Colour|Share|Nothing|match|matches|events?|All|New|Going|This|following|Close|Open|Week|Month|Day|Failed|Cannot|Weekly)\b/

const LAYERS = '.calendar, .calendar-list, .mini-month, [role=menu], [role=dialog], [role=status]'

/** Text of the pseudo-language outside brackets: dates, times and what people typed are not catalog text. */
async function unbracketed(page: Page, user: readonly string[]): Promise<string[]> {
  const texts = await page.locator(LAYERS).evaluateAll((roots) => {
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
      for (const el of [root, ...root.querySelectorAll('*')]) {
        if (!el.checkVisibility()) continue
        for (const attr of ['aria-label', 'title', 'placeholder']) seen(el.getAttribute(attr))
      }
    }
    return found
  })
  return [...new Set(texts)].filter(
    (t) =>
      !/\d|^(?:\p{L}|…)$|^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\.?$|^(?:GMT|BST|UTC)|^Enter$/u.test(t) &&
      !user.some((u) => t.includes(u)) &&
      !/^\[.*\]( \(\w+\))?$/.test(t),
  )
}

/** Opens each layer of the calendar besides the grid; `check` reads the screen at each one. */
async function walkSurfaces(page: Page, title: string, check: (surface: string) => Promise<void>): Promise<void> {
  const box = page.locator(`.event-box[data-event="${title}"]`)
  await expect(box).toBeVisible()
  await check('grid')
  await page.keyboard.press('?')
  await expect(page.getByRole('dialog')).toBeVisible()
  await check('shortcuts help')
  await page.keyboard.press('Escape')
  await page.locator('.cal-toolbar button[aria-haspopup=menu]').click()
  await expect(page.getByRole('menu')).toBeVisible()
  await check('options menu')
  await page.keyboard.press('Escape')
  await page.locator('.cal-item').first().click({ button: 'right' })
  await expect(page.getByRole('menu')).toBeVisible()
  await check('calendar menu')
  await page.keyboard.press('Escape')
  await box.click({ button: 'right' })
  await expect(page.getByRole('menu')).toBeVisible()
  await check('event menu')
  await page.keyboard.press('Escape')
  await box.click()
  await expect(page.locator('.event-popover')).toBeVisible()
  await check('popover')
  await page.keyboard.press('Escape')
  await box.click({ button: 'right' })
  await page.getByRole('menuitem').last().click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await check('scope dialog')
  await page.keyboard.press('Escape')
  const search = page.getByRole('searchbox')
  await search.fill(title.slice(0, 8))
  await expect(page.locator('section.cal-agenda .agenda-event').first()).toBeVisible()
  await check('search results')
  await search.fill('zzzqqq')
  await expect(page.locator('section.cal-agenda .agenda-event')).toHaveCount(0)
  await check('search without a match')
  await search.fill('')
  await page.goto(`${page.url().split('#')[0]}#/calendar/agenda/2031-01-01`)
  await expect(page.locator('.cal-agenda p.muted')).toBeVisible()
  await check('empty agenda')
  await page.goto(`${page.url().split('#')[0]}#/calendar/month/2030-06-13`)
  await expect(page.locator('.month-cell[data-day="2030-06-13"] .more')).toBeVisible()
  await check('month with a more link')
}

const seedScreens = async (
  seed: { event: (e: Record<string, unknown> & { title: string; start: string }) => Promise<string> },
  title: string,
) => {
  await seed.event({
    title,
    start: '2030-06-12T10:00',
    rule: { frequency: 'weekly', count: 3 },
    location: 'Salle 4 https://example.org/x',
    description: Array.from({ length: 10 }, (_, i) => `Ligne ${i + 1}`).join('\n'),
  })
  for (let i = 1; i <= 6; i++) await seed.event({ title: `${title} ${i}`, start: '2030-06-13T10:00' })
}

test('WM-CAL-112: fr-CA: menus, dialogs, search, empty agenda and the month link have no English', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Réunion équipe')
  await seedScreens(seed, title)
  await open('?lang=fr-CA#/calendar/week/2030-06-12')
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
  await walkSurfaces(page, title, async (surface) => {
    expect(await shown(page), `fr-CA, ${surface}`).not.toMatch(ENGLISH)
  })
})

test('WM-CAL-113: en-XA: menus, dialogs, search, empty agenda and the month link are pseudo-localized', async ({
  page,
  open,
  seed,
}) => {
  const title = unique('Réunion équipe')
  await seedScreens(seed, title)
  await open('?lang=en-XA#/calendar/week/2030-06-12')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
  const user = [title, 'Calendar', 'Europe/London', 'Salle 4', 'Ligne', 'alice@suite.test', 'zzzqqq', 'example.org']
  await walkSurfaces(page, title, async (surface) => {
    expect(await unbracketed(page, user), `en-XA, ${surface}`).toEqual([])
  })
})
