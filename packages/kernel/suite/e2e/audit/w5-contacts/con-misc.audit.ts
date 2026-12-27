import { assertWcagContrast } from '../../webmail/support.ts'
import { cardRows, contactsReady, expect, type Json, Jmap, newUser, rowOf, test } from './support.ts'

const person = (given: string, surname: string, extra: Json = {}): Json => ({
  name: {
    full: `${given} ${surname}`,
    components: [
      { kind: 'given', value: given },
      { kind: 'surname', value: surname },
    ],
  },
  emails: { e1: { address: `${given}.${surname}@example.org`.toLowerCase(), contexts: { work: true } } },
  phones: { p1: { number: '+44 20 7946 0001', features: { mobile: true } } },
  addresses: {
    a1: {
      components: [
        { kind: 'name', value: '1 High Street' },
        { kind: 'locality', value: 'London' },
      ],
    },
  },
  notes: { n1: { note: 'A note about them' } },
  ...extra,
})

test('WM-CON-076: light and dark: list, card and editor have no overflow and pass the contrast audit', async ({
  page,
  signIn,
}) => {
  const user = await newUser('con076')
  const jmap = await Jmap.as(user)
  const id = await jmap.createCard(person('Ada', 'Lovelace', { organizations: { o: { name: 'Analytical Engines' } } }))
  await jmap.createCard(person('Brian', 'Kernighan', { keywords: { VIP: true } }))
  await signIn(user, `#/contacts/${id}`)
  await contactsReady(page)
  await expect(page.getByRole('article', { name: 'Ada Lovelace' })).toBeVisible()
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    for (const width of [1440, 900]) {
      await page.setViewportSize({ width, height: 900 })
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
      expect(overflow, `${scheme} ${width}: the page scrolls sideways`).toBeLessThanOrEqual(0)
    }
    await assertWcagContrast(page, `contacts card, ${scheme}`)
    await page.getByRole('article', { name: 'Ada Lovelace' }).getByRole('button', { name: 'Edit' }).click()
    await expect(page.getByRole('form', { name: 'Edit contact' })).toBeVisible()
    await assertWcagContrast(page, `contact editor, ${scheme}`)
    await page.getByRole('form', { name: 'Edit contact' }).getByRole('button', { name: 'Cancel' }).click()
  }
})

test('WM-CON-076: the toolbar buttons of Contacts have the design system heights', async ({ page, signIn }) => {
  await signIn(await newUser('con076b'), '#/contacts')
  await contactsReady(page)
  const heights = await page
    .locator('.contacts-toolbar button')
    .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)))
  // the calendar's toolbar buttons use the same heights (apps.suite.ts checks the pair)
  for (const h of heights) expect([28, 32, 36]).toContain(h)
})

test('WM-CON-077: a card created or destroyed elsewhere appears and disappears without a reload; a new book too', async ({
  page,
  signIn,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'the push stream is an EventSource: not available in the WebKit runs of this suite',
  )
  const user = await newUser('con077')
  const jmap = await Jmap.as(user)
  await signIn(user, '#/contacts')
  await contactsReady(page)
  await expect(cardRows(page)).toHaveCount(0)
  const id = await jmap.createCard(person('Push', 'Arrival'))
  await expect(rowOf(page, 'Push Arrival')).toBeVisible()
  await jmap.createBook('Pushed Book')
  await expect(page.locator('[data-book="Pushed Book"]')).toBeVisible()
  await jmap.destroyCard(id)
  await expect(rowOf(page, 'Push Arrival')).toHaveCount(0)
})

test('WM-CON-078: landmarks and names: Contacts section, letter regions, form, article, aria-current, VIP star, alerts', async ({
  page,
  signIn,
}) => {
  const user = await newUser('con078')
  const jmap = await Jmap.as(user)
  const id = await jmap.createCard(person('Ada', 'Lovelace'))
  await jmap.createCard(person('Brian', 'Kernighan'))
  await signIn(user, `#/contacts/${id}`)
  await contactsReady(page)
  const list = page.getByRole('region', { name: 'Contacts' })
  await expect(list.getByRole('region', { name: 'L' })).toContainText('Ada Lovelace')
  await expect(list.getByRole('region', { name: 'K' })).toContainText('Brian Kernighan')
  await expect(rowOf(page, 'Ada Lovelace')).toHaveAttribute('aria-current', 'true')
  await expect(rowOf(page, 'Brian Kernighan')).not.toHaveAttribute('aria-current', /.*/)
  await expect(page.getByRole('navigation', { name: 'Address books' })).toBeVisible()
  await expect(page.getByRole('searchbox', { name: 'Search contacts' })).toBeVisible()
  const card = page.getByRole('article', { name: 'Ada Lovelace' })
  await expect(card.getByRole('button', { name: 'VIP' })).toHaveAttribute('aria-pressed', 'false')
  await expect(card.getByRole('region', { name: 'Mail with Ada Lovelace' })).toBeVisible()
  await card.getByRole('button', { name: 'Edit' }).click()
  const form = page.getByRole('form', { name: 'Edit contact' })
  await form.getByLabel('First name').fill('')
  await form.getByLabel('Last name').fill('')
  await form.getByRole('button', { name: 'Add email' }).click()
  await form.getByLabel('Email 1', { exact: true }).fill('bad')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByRole('alert')).toBeVisible()
  // every field of the editor has an accessible name
  const unnamed = await form
    .locator('input:not([type=file]), select, textarea')
    .evaluateAll((els) =>
      els
        .filter((e) => !(e.getAttribute('aria-label') || (e as HTMLInputElement).labels?.length))
        .map((e) => e.outerHTML.slice(0, 80)),
    )
  expect(unnamed).toEqual([])
})
