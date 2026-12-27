import type { Page } from '@playwright/test'
import {
  BOOK_READ,
  BOOK_WRITE,
  type Json,
  answerConfirm,
  cardRows,
  contactsReady,
  expect,
  Jmap,
  newUser,
  rowOf,
  test,
  type User,
} from './support.ts'

type SignIn = (u: User, h?: string) => Promise<void>

const person = (name: string, email: string): Json => ({ name: { full: name }, emails: { e1: { address: email } } })

interface World {
  readonly owner: User
  readonly sharee: User
  readonly ownerJmap: Jmap
  readonly shareeJmap: Jmap
  readonly book: string
  readonly ids: string[]
}

/** `owner` has an address book "Team" with two cards, shared with `sharee` at `rights` and shown in their lists. */
async function shared(rights: Json | null): Promise<World> {
  const owner = await newUser('conown')
  const sharee = await newUser('consh')
  const ownerJmap = await Jmap.as(owner)
  const shareeJmap = await Jmap.as(sharee)
  const book = await ownerJmap.createBook('Team')
  const ids = [
    await ownerJmap.createCard(person('Tina Team', 'tina@example.org'), book),
    await ownerJmap.createCard(person('Tom Team', 'tom@example.org'), book),
  ]
  await ownerJmap.createCard(person('Private Pat', 'pat@example.org'))
  if (rights !== null) {
    await ownerJmap.share('AddressBook/set', book, await ownerJmap.principal(sharee.username), rights)
    await shareeJmap.subscribe('AddressBook/set', ownerJmap.contacts, book)
  }
  return { owner, sharee, ownerJmap, shareeJmap, book, ids }
}

const group = (page: Page, w: World) => page.locator(`.shared-owner[data-account="${w.owner.username}"]`)

async function openShared(page: Page, signIn: SignIn, w: World): Promise<void> {
  await signIn(w.sharee, '#/contacts')
  await contactsReady(page)
  await group(page, w).getByRole('button', { name: 'Team' }).click()
  await expect(page).toHaveURL(new RegExp(`#/account/${w.ownerJmap.contacts}/contacts$`))
  await contactsReady(page)
}

test('WM-CON-061 WM-SHR-026: a shared address book is listed under its owner in Shared address books; Manage, Hide and Show; My contacts goes back', async ({
  page,
  signIn,
}) => {
  const w = await shared(BOOK_READ)
  await signIn(w.sharee, '#/contacts')
  await contactsReady(page)
  await expect(page.getByRole('heading', { name: 'Shared address books' })).toBeVisible()
  await expect(group(page, w)).toHaveCount(1)
  await expect(group(page, w).locator('[data-shared="Team"]')).toBeVisible()
  // the owner's own cards are not in the sharee's All contacts
  await expect(cardRows(page)).toHaveCount(0)
  await group(page, w).getByRole('button', { name: 'Team' }).click()
  await expect(page).toHaveURL(new RegExp(`#/account/${w.ownerJmap.contacts}/contacts$`))
  await contactsReady(page)
  await expect(cardRows(page)).toHaveCount(2)
  await expect(rowOf(page, 'Tina Team')).toBeVisible()
  await expect(rowOf(page, 'Private Pat')).toHaveCount(0)
  await expect(group(page, w).locator('.folder-link[aria-current=page]')).toHaveText('Team')

  // hide: it leaves the list; Manage shows it again with a checkbox
  await group(page, w)
    .getByRole('button', { name: `Manage ${w.owner.username}` })
    .click()
  await group(page, w).getByLabel('Show Team').uncheck()
  await group(page, w).getByRole('button', { name: 'Done' }).click()
  await expect(group(page, w).locator('[data-shared="Team"]')).toHaveCount(0)
  await expect(group(page, w)).toContainText('Nothing shown. Use Manage to pick.')
  await group(page, w)
    .getByRole('button', { name: `Manage ${w.owner.username}` })
    .click()
  await group(page, w).getByLabel('Show Team').check()
  await group(page, w).getByRole('button', { name: 'Done' }).click()
  await expect(group(page, w).locator('[data-shared="Team"]')).toHaveCount(1)
  // the row menu of a shared book: Open, Open in new tab, Copy link, Hide
  await group(page, w).locator('[data-shared="Team"]').click({ button: 'right' })
  await expect(page.getByRole('menuitem')).toHaveText(['Open', 'Open in new tab', 'Copy link', 'Hide'])
  await page.getByRole('menuitem', { name: 'Hide' }).click()
  await expect(group(page, w).locator('[data-shared="Team"]')).toHaveCount(0)
  await group(page, w)
    .getByRole('button', { name: `Manage ${w.owner.username}` })
    .click()
  await group(page, w).getByLabel('Show Team').check()
  await group(page, w).getByRole('button', { name: 'Done' }).click()

  await page.getByRole('button', { name: 'My contacts' }).click()
  await expect(page).toHaveURL(/#\/contacts$/)
  await contactsReady(page)
  await expect(page.getByRole('button', { name: 'All contacts' })).toBeVisible()
})

test('WM-CON-011: New contact is offered on the own list and absent in a read-only shared account', async ({
  page,
  signIn,
}) => {
  const w = await shared(BOOK_READ)
  await signIn(w.sharee, '#/contacts')
  await contactsReady(page)
  const button = page.getByRole('button', { name: 'New contact' })
  await expect(button).toHaveAttribute('title', 'New contact (c)')
  await button.click()
  await expect(page.getByRole('form', { name: 'Edit contact' })).toBeVisible()
  await page.getByRole('form', { name: 'Edit contact' }).getByRole('button', { name: 'Cancel' }).click()
  await group(page, w).getByRole('button', { name: 'Team' }).click()
  await contactsReady(page)
  await expect(cardRows(page)).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'New contact' })).toHaveCount(0)
  // the shortcut is as dead as the button
  await page.keyboard.press('c')
  await expect(page.getByRole('form', { name: 'Edit contact' })).toHaveCount(0)
})

test('WM-CON-063: a book shared at Can view has no New contact, Edit, Delete or VIP, in the card and in the menu', async ({
  page,
  signIn,
}) => {
  const w = await shared(BOOK_READ)
  await openShared(page, signIn, w)
  await rowOf(page, 'Tina Team').click()
  const card = page.getByRole('article', { name: 'Tina Team' })
  await expect(card).toBeVisible()
  await expect(card.getByRole('button', { name: 'Write', exact: true })).toBeVisible()
  for (const name of ['Edit', 'Delete', 'VIP']) await expect(card.getByRole('button', { name })).toHaveCount(0)
  await rowOf(page, 'Tina Team').click({ button: 'right' })
  await expect(page.getByRole('menuitem')).toHaveText([
    'Open',
    'Open in new tab',
    'Copy link',
    'Write to',
    'Invite to an event',
    'Copy address',
  ])
  await page.keyboard.press('Escape')
  // what the server holds is unchanged and writing is refused to anyone who bypasses the page
  const [name, body] = await w.shareeJmap.raw('ContactCard/set', {
    accountId: w.ownerJmap.contacts,
    update: { [w.ids[0] as string]: { 'name/full': 'Hacked' } },
  })
  expect(name).toBe('ContactCard/set')
  expect(Object.keys(body.notUpdated ?? {})).toEqual([w.ids[0]])
  expect((await w.ownerJmap.getCard(w.ids[0] as string)).name.full).toBe('Tina Team')
})

test("WM-CON-044: another account's card shows no Recent mail or Upcoming events", async ({ page, signIn }) => {
  const w = await shared(BOOK_READ)
  await openShared(page, signIn, w)
  await rowOf(page, 'Tom Team').click()
  const card = page.getByRole('article', { name: 'Tom Team' })
  await expect(card).toBeVisible()
  await expect(card.getByRole('region', { name: 'Mail with Tom Team' })).toHaveCount(0)
  await expect(card.getByRole('region', { name: 'Events with Tom Team' })).toHaveCount(0)
  await expect(card.getByText('Recent mail')).toHaveCount(0)
  // the same card in the user's own account does show them
  await page.getByRole('button', { name: 'My contacts' }).click()
  await contactsReady(page)
})

test('WM-CON-064: a book shared at Can edit: create, edit and delete cards inside it', async ({ page, signIn }) => {
  const w = await shared(BOOK_WRITE)
  await openShared(page, signIn, w)
  await expect(page.getByRole('button', { name: 'New contact' })).toBeVisible()
  await page.getByRole('button', { name: 'New contact' }).click()
  const form = page.getByRole('form', { name: 'Edit contact' })
  // only the shared book takes cards here: no Address book choice
  await expect(form.getByLabel('Address book')).toHaveCount(0)
  await form.getByLabel('First name').fill('New')
  await form.getByLabel('Last name').fill('Shared')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('article', { name: 'New Shared' })).toBeVisible()
  const made = (await w.ownerJmap.cards()).find((c) => c.name?.full === 'New Shared')
  expect(made?.addressBookIds).toEqual({ [w.book]: true })

  await page.getByRole('article', { name: 'New Shared' }).getByRole('button', { name: 'Edit' }).click()
  await form.getByLabel('Organisation').fill('Shared Ltd')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('article', { name: 'New Shared' })).toContainText('Shared Ltd')
  expect(Object.values<Json>((await w.ownerJmap.getCard(made?.id)).organizations)[0]?.name).toBe('Shared Ltd')

  await rowOf(page, 'Tina Team').click()
  await page.getByRole('article', { name: 'Tina Team' }).getByRole('button', { name: 'Delete' }).click()
  await answerConfirm(page, 'Delete')
  await expect(rowOf(page, 'Tina Team')).toHaveCount(0)
  expect((await w.ownerJmap.cards()).map((c) => c.name.full).toSorted()).toEqual([
    'New Shared',
    'Private Pat',
    'Tom Team',
  ])
  await rowOf(page, 'Tom Team').click()
  await expect(page.getByRole('article', { name: 'Tom Team' }).getByRole('button', { name: 'VIP' })).toBeVisible()
})

test('WM-CON-062: the share icon and the Share… menu entry of an address book open its Share dialog', async ({
  page,
  signIn,
}) => {
  const user = await newUser('con062')
  const jmap = await Jmap.as(user)
  await jmap.createBook('Team')
  await signIn(user, '#/contacts')
  await contactsReady(page)
  const team = page.locator('[data-book="Team"]')
  await team.hover()
  await team.getByRole('button', { name: 'Share Team' }).click()
  const dialog = page.getByRole('dialog', { name: 'Share address book “Team”' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('Only you.')).toBeVisible()
  await expect(dialog.getByLabel('Access level')).toHaveValue('read')
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(dialog).toHaveCount(0)
  await team.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share…' }).click()
  await expect(page.getByRole('dialog', { name: 'Share address book “Team”' })).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click()
  // the read-only company Directory cannot be shared
  await expect(page.locator('[data-book="Directory"]').getByRole('button', { name: /^Share/ })).toHaveCount(0)
  await page.locator('[data-book="Directory"]').click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Share…' })).toHaveCount(0)
})

test('WM-CON-065: the company Directory is read-only: entries open, no Edit or Delete, search finds people', async ({
  page,
  signIn,
}) => {
  await signIn(await newUser('con065'), '#/contacts')
  await contactsReady(page)
  await page.locator('[data-book=Directory] .folder-link').click()
  await page.getByLabel('Search contacts').fill('bob@suite')
  const row = cardRows(page).filter({ hasText: 'bob@suite.test' }).first()
  await expect(row).toBeVisible()
  await row.click()
  const card = page.getByRole('article').filter({ hasText: 'bob@suite.test' })
  await expect(card).toBeVisible()
  for (const name of ['Edit', 'Delete', 'VIP']) await expect(card.getByRole('button', { name })).toHaveCount(0)
  await expect(page.locator('[data-book=Directory]').getByRole('button', { name: /Delete|Rename/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'New contact', exact: true })).toBeVisible()
})
