import type { Page } from '@playwright/test'
import {
  answerConfirm,
  bugShot,
  type Json,
  cardRows,
  contactsReady,
  expect,
  Jmap,
  newUser,
  rowOf,
  test,
  type User,
  withoutCapabilities,
} from './support.ts'

type SignIn = (u: User, h?: string) => Promise<void>

const zoe = (extra: Json = {}): Json => ({
  name: {
    full: 'Zoe Tester',
    components: [
      { kind: 'given', value: 'Zoe' },
      { kind: 'surname', value: 'Tester' },
    ],
  },
  emails: { e1: { address: 'zoe@example.org', contexts: { work: true } } },
  phones: { p1: { number: '+44 20 7946 0000', features: { voice: true } } },
  ...extra,
})

async function seeded(page: Page, signIn: SignIn, label: string, card: Json = zoe()) {
  const user = await newUser(label)
  const jmap = await Jmap.as(user)
  const id = await jmap.createCard(card)
  await signIn(user, `#/contacts/${id}`)
  await contactsReady(page)
  return { jmap, id, user }
}

const composeTo = (page: Page) => page.getByRole('region', { name: 'Compose' }).locator('input[name=to]')

test('WM-CON-026: saving a new contact opens its card at its own URL with its row selected', async ({
  page,
  signIn,
}) => {
  const user = await newUser('con026')
  const jmap = await Jmap.as(user)
  await signIn(user, '#/contacts')
  await contactsReady(page)
  await page.getByRole('button', { name: 'New contact' }).click()
  const form = page.getByRole('form', { name: 'Edit contact' })
  await form.getByLabel('First name').fill('Fresh')
  await form.getByLabel('Last name').fill('Card')
  await form.getByRole('button', { name: 'Save' }).click()
  const [made] = await jmap.cards()
  await expect(page).toHaveURL(new RegExp(`#/contacts/${made?.id}$`))
  await expect(page.getByRole('article', { name: 'Fresh Card' })).toBeVisible()
  await expect(rowOf(page, 'Fresh Card')).toHaveAttribute('aria-current', 'true')
})

test('WM-CON-028: the email on the card is a "Write to" button that opens Compose to that person', async ({
  page,
  signIn,
}) => {
  test.fail(
    true,
    "BUG w5-contacts-03: Write, the email link and the row menu's Write to open no compose window on the Contacts screen",
  )
  await seeded(page, signIn, 'con028')
  const card = page.getByRole('article', { name: 'Zoe Tester' })
  const button = card.getByRole('button', { name: 'zoe@example.org' })
  await expect(button).toHaveAttribute('title', 'Write to zoe@example.org')
  await expect(card.locator('dt', { hasText: 'Work email' })).toBeVisible()
  await button.click()
  await bugShot(page, 'w5-contacts-03', () =>
    expect(composeTo(page)).toHaveValue('Zoe Tester <zoe@example.org>, ', { timeout: 3000 }),
  )
})

test('WM-CON-029: Write opens Compose to the first email', async ({ page, signIn }) => {
  test.fail(
    true,
    "BUG w5-contacts-03: Write, the email link and the row menu's Write to open no compose window on the Contacts screen",
  )
  await seeded(page, signIn, 'con029')
  await page.getByRole('article', { name: 'Zoe Tester' }).getByRole('button', { name: 'Write', exact: true }).click()
  await bugShot(page, 'w5-contacts-03', () =>
    expect(composeTo(page)).toHaveValue('Zoe Tester <zoe@example.org>, ', { timeout: 3000 }),
  )
})

test('WM-CON-029: Write is absent when the contact has no email', async ({ page, signIn }) => {
  const { jmap } = await seeded(page, signIn, 'con029b')
  const noMail = await jmap.createCard({ name: { full: 'No Mail' } })
  await page.goto(`/webmail/#/contacts/${noMail}`)
  const card = page.getByRole('article', { name: 'No Mail' })
  await expect(card).toBeVisible()
  await expect(card.getByRole('button', { name: 'Write', exact: true })).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Invite' })).toHaveCount(0)
})

test('WM-CON-031: Invite is hidden on the card and in the row menu when the server has no Calendars', async ({
  page,
  signIn,
  context,
}) => {
  const user = await newUser('con031')
  const id = await (await Jmap.as(user)).createCard(zoe())
  await signIn(user, `#/contacts/${id}`)
  await contactsReady(page)
  const card = page.getByRole('article', { name: 'Zoe Tester' })
  await expect(card.getByRole('button', { name: 'Invite' })).toBeVisible()
  await rowOf(page, 'Zoe Tester').click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Invite to an event' })).toBeVisible()
  await page.keyboard.press('Escape')

  const off = await context.newPage()
  await withoutCapabilities(off, ['urn:ietf:params:jmap:calendars'])
  await off.goto(`/webmail/#/contacts/${id}`)
  await contactsReady(off)
  const offCard = off.getByRole('article', { name: 'Zoe Tester' })
  await expect(offCard.getByRole('button', { name: 'Write', exact: true })).toBeVisible()
  await expect(offCard.getByRole('button', { name: 'Invite' })).toHaveCount(0)
  await expect(offCard.getByRole('region', { name: 'Events with Zoe Tester' })).toHaveCount(0)
  await rowOf(off, 'Zoe Tester').click({ button: 'right' })
  await expect(off.getByRole('menuitem', { name: 'Write to' })).toBeVisible()
  await expect(off.getByRole('menuitem', { name: 'Invite to an event' })).toHaveCount(0)
})

test('WM-CON-032: Call and the number are tel: links with the digits only', async ({ page, signIn }) => {
  const { jmap } = await seeded(page, signIn, 'con032')
  const card = page.getByRole('article', { name: 'Zoe Tester' })
  await expect(card.getByRole('link', { name: 'Call' })).toHaveAttribute('href', 'tel:+442079460000')
  await expect(card.locator('dd a')).toHaveAttribute('href', 'tel:+442079460000')
  await expect(card.locator('dt', { hasText: 'Other phone' })).toBeVisible()
  // no phone, no Call
  const id = await jmap.createCard({ name: { full: 'Silent One' } })
  await page.goto(`/webmail/#/contacts/${id}`)
  await expect(page.getByRole('article', { name: 'Silent One' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Call' })).toHaveCount(0)
})

test('WM-CON-033: Edit prefills the form; only the changed property is patched and hidden properties survive', async ({
  page,
  signIn,
}) => {
  const { jmap, id } = await seeded(
    page,
    signIn,
    'con033',
    zoe({
      organizations: { org9: { name: 'Old Org', sortAs: 'old' } },
      nicknames: { n1: { name: 'Zed' } },
      titles: { t1: { name: 'Chief Tester', kind: 'title' } },
      addresses: {
        a1: {
          components: [
            { kind: 'name', value: '9 Low Road' },
            { kind: 'locality', value: 'Leeds' },
          ],
          full: '9 Low Road, Leeds',
        },
      },
      notes: { n1: { note: 'kept note' } },
      anniversaries: { an1: { kind: 'birth', date: { '@type': 'PartialDate', year: 1990, month: 5, day: 1 } } },
      keywords: { VIP: true },
    }),
  )
  const before = await jmap.getCard(id)
  const card = page.getByRole('article', { name: 'Zoe Tester' })
  await card.getByRole('button', { name: 'Edit' }).click()
  const form = page.getByRole('form', { name: 'Edit contact' })
  await expect(form.getByLabel('First name')).toHaveValue('Zoe')
  await expect(form.getByLabel('Last name')).toHaveValue('Tester')
  await expect(form.getByLabel('Organisation')).toHaveValue('Old Org')
  await expect(form.getByLabel('Email 1', { exact: true })).toHaveValue('zoe@example.org')
  await expect(form.getByLabel('Email 1 type')).toHaveValue('work')
  await expect(form.getByLabel('Phone 1', { exact: true })).toHaveValue('+44 20 7946 0000')
  await expect(form.getByLabel('Street 1')).toHaveValue('9 Low Road')
  await expect(form.getByLabel('City 1')).toHaveValue('Leeds')
  await expect(form.getByLabel('Notes')).toHaveValue('kept note')
  await form.getByLabel('Organisation').fill('New Org')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(card).toContainText('New Org')
  const after = await jmap.getCard(id)
  expect(Object.values<Json>(after.organizations)[0]).toMatchObject({ name: 'New Org', sortAs: 'old' })
  for (const key of [
    'name',
    'emails',
    'phones',
    'addresses',
    'notes',
    'nicknames',
    'titles',
    'anniversaries',
    'keywords',
    'uid',
  ])
    expect(after[key], key).toEqual(before[key])
})

test('WM-CON-034: Delete asks first; Cancel keeps the card, Delete removes it and returns to the list', async ({
  page,
  signIn,
}) => {
  const { jmap, id } = await seeded(page, signIn, 'con034')
  const card = page.getByRole('article', { name: 'Zoe Tester' })
  await card.getByRole('button', { name: 'Delete' }).click()
  const dialog = page.getByRole('dialog', { name: 'Delete Zoe Tester?' })
  await expect(dialog).toBeVisible()
  await answerConfirm(page, 'Cancel')
  await expect(dialog).toHaveCount(0)
  await expect(card).toBeVisible()
  expect(await jmap.getCard(id)).toBeTruthy()
  await card.getByRole('button', { name: 'Delete' }).click()
  await answerConfirm(page, 'Delete')
  await expect(rowOf(page, 'Zoe Tester')).toHaveCount(0)
  await expect(page).toHaveURL(/#\/contacts$/)
  await expect(page.locator('.empty-reader')).toBeVisible()
  expect(await jmap.cards()).toEqual([])
})

test('WM-CON-035: a card that is gone says so; one destroyed elsewhere leaves the list', async ({ page, signIn }) => {
  const user = await newUser('con035')
  const jmap = await Jmap.as(user)
  const keep = await jmap.createCard(zoe())
  const doomed = await jmap.createCard({ name: { full: 'Doomed Card' } })
  await signIn(user, `#/contacts/${doomed}`)
  await contactsReady(page)
  await expect(page.getByRole('article', { name: 'Doomed Card' })).toBeVisible()
  await jmap.destroyCard(doomed)
  await expect(rowOf(page, 'Doomed Card')).toHaveCount(0)
  await expect(page.getByText('This contact no longer exists.')).toBeVisible()
  // a link to a card that never existed
  await page.goto(`/webmail/#/contacts/${doomed}`)
  await expect(page.getByText('This contact no longer exists.')).toBeVisible()
  await page.goto(`/webmail/#/contacts/${keep}`)
  await expect(page.getByRole('article', { name: 'Zoe Tester' })).toBeVisible()
})

test('WM-CON-036: the card shows Loading… until it arrives', async ({ page, signIn }) => {
  const user = await newUser('con036')
  const id = await (await Jmap.as(user)).createCard(zoe())
  await signIn(user, '#/contacts')
  await contactsReady(page)
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/api', async (route) => {
    const calls = (route.request().postDataJSON() as { methodCalls: [string, Json][] }).methodCalls
    if (calls.some(([m, a]) => m === 'ContactCard/get' && Array.isArray(a.ids))) await gate
    await route.fallback()
  })
  await rowOf(page, 'Zoe Tester').click()
  await expect(page).toHaveURL(new RegExp(`#/contacts/${id}$`))
  await expect(page.locator('.contact-pane').getByText('Loading…')).toBeVisible()
  release()
  await expect(page.getByRole('article', { name: 'Zoe Tester' })).toBeVisible()
})

test('WM-CON-037: the VIP star toggles aria-pressed and its title, and stores the VIP keyword', async ({
  page,
  signIn,
}) => {
  const { jmap, id } = await seeded(page, signIn, 'con037')
  const star = page.getByRole('article', { name: 'Zoe Tester' }).getByRole('button', { name: 'VIP' })
  await expect(star).toHaveAttribute('aria-pressed', 'false')
  await expect(star).toHaveAttribute('title', 'Add to VIPs')
  await star.click()
  await expect(star).toHaveAttribute('aria-pressed', 'true')
  await expect(star).toHaveAttribute('title', 'Remove from VIPs')
  expect((await jmap.getCard(id)).keywords).toEqual({ VIP: true })
  await expect(rowOf(page, 'Zoe Tester').getByRole('img', { name: 'VIP' })).toBeVisible()
  await star.click()
  await expect(star).toHaveAttribute('aria-pressed', 'false')
  expect((await jmap.getCard(id)).keywords ?? null).toBeNull()
  await expect(rowOf(page, 'Zoe Tester').getByRole('img', { name: 'VIP' })).toHaveCount(0)
})

test('WM-CON-041: Find all conversations opens the mail search for the contact', async ({ page, signIn }) => {
  await seeded(page, signIn, 'con041')
  const mail = page.getByRole('region', { name: 'Mail with Zoe Tester' })
  await mail.getByRole('button', { name: 'Find all conversations' }).click()
  await expect(page).toHaveURL(/#\/search\/from%3Azoe%40example\.org%20OR%20to%3Azoe%40example\.org$/)
  await expect(page.getByLabel('Search mail')).toHaveValue('from:zoe@example.org OR to:zoe@example.org')
})

test('WM-CON-042: Recent mail says Loading… and then No mail yet.', async ({ page, signIn }) => {
  const user = await newUser('con042')
  const id = await (await Jmap.as(user)).createCard(zoe())
  await signIn(user, '#/contacts')
  await contactsReady(page)
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/api', async (route) => {
    const calls = (route.request().postDataJSON() as { methodCalls: [string][] }).methodCalls
    if (calls.some(([m]) => m === 'Email/query')) await gate
    await route.fallback()
  })
  await page.goto(`/webmail/#/contacts/${id}`)
  const mail = page.getByRole('region', { name: 'Mail with Zoe Tester' })
  await expect(mail.getByText('Loading…')).toBeVisible()
  release()
  await expect(mail.getByText('No mail yet.')).toBeVisible()
  await expect(mail.getByText('Loading…')).toHaveCount(0)
})

test('WM-CON-043: Upcoming events says Nothing planned. when there are none', async ({ page, signIn }) => {
  await seeded(page, signIn, 'con043')
  const events = page.getByRole('region', { name: 'Events with Zoe Tester' })
  await expect(events.getByRole('heading', { name: 'Upcoming events' })).toBeVisible()
  await expect(events.getByText('Nothing planned.')).toBeVisible()
  await expect(cardRows(page)).toHaveCount(1)
})
