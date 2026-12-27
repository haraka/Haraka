import type { Page } from '@playwright/test'
import {
  answerConfirm,
  answerText,
  type Json,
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

const person = (name: string, email: string, extra: Json = {}): Json => ({
  name: { full: name },
  emails: { e1: { address: email } },
  ...extra,
})

async function open(page: Page, signIn: SignIn, label: string, seed: (j: Jmap) => Promise<void> = async () => {}) {
  const user = await newUser(label)
  const jmap = await Jmap.as(user)
  await seed(jmap)
  await signIn(user, '#/contacts')
  await contactsReady(page)
  return jmap
}

const book = (page: Page, name: string) => page.locator(`[data-book="${name}"]`)

test('WM-CON-054: search by the server text filter: debounced, Enter at once, Escape clears', async ({
  page,
  signIn,
}) => {
  await open(page, signIn, 'con054', async (j) => {
    await j.createCard(person('Jazz Player', 'jp@example.org'))
    await j.createCard(person('Rock Player', 'rp@example.org', { notes: { n: { note: 'plays jazz on Sundays' } } }))
    await j.createCard(person('Folk Singer', 'fs@example.org'))
  })
  const queries: number[] = []
  await page.route('**/jmap/api', async (route) => {
    const calls = (route.request().postDataJSON() as { methodCalls: [string, { filter?: unknown }][] }).methodCalls
    if (calls.some(([m, a]) => m === 'ContactCard/query' && JSON.stringify(a.filter ?? null).includes('"text"')))
      queries.push(Date.now())
    await route.fallback()
  })
  await page.keyboard.press('/')
  const search = page.getByLabel('Search contacts')
  await expect(search).toBeFocused()
  // typed with pauses shorter than the debounce: one query for the whole word
  await search.pressSequentially('jazz', { delay: 40 })
  const typed = Date.now()
  await expect(cardRows(page)).toHaveCount(2)
  expect(queries).toHaveLength(1)
  expect(queries[0]).toBeGreaterThanOrEqual(typed - 40 + 150)
  await expect(page.locator('.pane-title')).toHaveText('Contacts matching “jazz”')
  await expect(rowOf(page, 'Folk Singer')).toHaveCount(0)

  await search.press('Escape')
  await expect(search).toHaveValue('')
  await expect(cardRows(page)).toHaveCount(3)
  await expect(page.locator('.pane-title')).toHaveText('Contacts')

  // Enter runs the query without waiting for the pause
  queries.length = 0
  await search.fill('folk')
  const before = Date.now()
  await search.press('Enter')
  await expect(cardRows(page)).toHaveCount(1)
  expect(queries).toHaveLength(1)
  expect(queries[0] ?? Infinity).toBeLessThan(before + 190)
})

test('WM-CON-055: search combines with the selected address book and with VIPs; the text stays when switching', async ({
  page,
  signIn,
}) => {
  await open(page, signIn, 'con055', async (j) => {
    const work = await j.createBook('Work')
    await j.createCard(person('Alma Home', 'alma@example.org'))
    await j.createCard(person('Alma Work', 'alma@work.example', { keywords: { VIP: true } }), work)
    await j.createCard(person('Alma Boss', 'boss@work.example'), work)
    await j.createCard(person('Brian Work', 'brian@work.example'), work)
  })
  const search = page.getByLabel('Search contacts')
  await search.fill('alma')
  await expect(cardRows(page)).toHaveCount(3)
  await book(page, 'Work').locator('.folder-link').click()
  await expect(cardRows(page)).toHaveCount(2)
  await expect(rowOf(page, 'Alma Home')).toHaveCount(0)
  await expect(search).toHaveValue('alma')
  await page.getByRole('button', { name: 'VIPs' }).click()
  await expect(cardRows(page)).toHaveCount(1)
  await expect(rowOf(page, 'Alma Work')).toBeVisible()
  await page.getByRole('button', { name: 'All contacts' }).click()
  await expect(cardRows(page)).toHaveCount(3)
  await expect(search).toHaveValue('alma')
  await book(page, 'Contacts').locator('.folder-link').click()
  await expect(cardRows(page)).toHaveCount(1)
  await expect(rowOf(page, 'Alma Home')).toBeVisible()
})

test('WM-CON-056: All contacts leaves out the read-only Directory, which is listed on its own', async ({
  page,
  signIn,
}) => {
  await open(page, signIn, 'con056', async (j) => {
    await j.createCard(person('Only Mine', 'mine@example.org'))
  })
  await expect(cardRows(page)).toHaveCount(1)
  await expect(book(page, 'Directory')).toBeVisible()
  await expect(book(page, 'Contacts')).toBeVisible()
  await book(page, 'Directory').locator('.folder-link').click()
  await expect(book(page, 'Directory')).toHaveClass(/current/)
  await expect(rowOf(page, 'alice@suite.test').first()).toBeVisible()
  await expect(rowOf(page, 'Only Mine')).toHaveCount(0)
  await page.getByRole('button', { name: 'All contacts' }).click()
  await expect(cardRows(page)).toHaveCount(1)
  await expect(rowOf(page, 'alice@suite.test')).toHaveCount(0)
})

test('WM-CON-057: choosing an address book marks it, reloads the list, and an empty book shows none', async ({
  page,
  signIn,
}) => {
  await open(page, signIn, 'con057', async (j) => {
    await j.createBook('Empty Book')
    await j.createCard(person('In Default', 'd@example.org'))
  })
  await expect(page.getByRole('button', { name: 'All contacts' })).toHaveAttribute('aria-current', 'page')
  await book(page, 'Empty Book').locator('.folder-link').click()
  await expect(book(page, 'Empty Book')).toHaveClass(/current/)
  await expect(book(page, 'Empty Book').locator('.folder-link')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('button', { name: 'All contacts' })).not.toHaveAttribute('aria-current', 'page')
  await expect(cardRows(page)).toHaveCount(0)
  await expect(page.getByText('No contacts yet.')).toBeVisible()
  await book(page, 'Contacts').locator('.folder-link').click()
  await expect(cardRows(page)).toHaveCount(1)
})

test('WM-CON-058: New address book: dialog, Create, Cancel, and an empty name does nothing', async ({
  page,
  signIn,
}) => {
  const jmap = await open(page, signIn, 'con058')
  await page.getByRole('button', { name: 'New address book' }).click()
  const dialog = page.getByRole('dialog', { name: 'New address book' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await page.getByRole('button', { name: 'New address book' }).click()
  await dialog.getByRole('textbox').fill('   ')
  await expect(dialog.getByRole('button', { name: 'Create', exact: true })).toBeDisabled()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect((await jmap.books()).map((b) => b.name).toSorted()).toEqual(['Contacts', 'Directory'])
  await page.getByRole('button', { name: 'New address book' }).click()
  await answerText(page, '  Clients ', 'Create')
  await expect(book(page, 'Clients')).toBeVisible()
  expect((await jmap.books()).map((b) => b.name).toSorted()).toEqual(['Clients', 'Contacts', 'Directory'])
})

test('WM-CON-059: rename an address book by its pencil or its menu; the editor offers the new name', async ({
  page,
  signIn,
}) => {
  const jmap = await open(page, signIn, 'con059', async (j) => {
    await j.createBook('Work')
  })
  await book(page, 'Work').hover()
  await book(page, 'Work').getByRole('button', { name: 'Rename Work' }).click()
  const dialog = page.getByRole('dialog', { name: 'Rename Work' })
  await expect(dialog.getByRole('textbox')).toHaveValue('Work')
  await answerText(page, 'Clients', 'Rename')
  await expect(book(page, 'Clients')).toBeVisible()
  await expect(book(page, 'Work')).toHaveCount(0)
  await book(page, 'Clients').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename…' }).click()
  await answerText(page, 'Customers', 'Rename')
  await expect(book(page, 'Customers')).toBeVisible()
  expect((await jmap.books()).map((b) => b.name)).toContain('Customers')
  await page.getByRole('button', { name: 'New contact' }).click()
  await expect(
    page.getByRole('form', { name: 'Edit contact' }).getByLabel('Address book').locator('option'),
  ).toHaveText(['Contacts', 'Customers'])
})

test('WM-CON-060: delete an address book with its contacts after asking; the default book cannot be deleted', async ({
  page,
  signIn,
}) => {
  const jmap = await open(page, signIn, 'con060', async (j) => {
    const doomed = await j.createBook('Doomed')
    await j.createCard(person('In Doomed', 'doomed@example.org'), doomed)
    await j.createCard(person('In Default', 'default@example.org'))
  })
  await expect(book(page, 'Contacts').getByRole('button', { name: 'Delete Contacts' })).toHaveCount(0)
  await book(page, 'Contacts').click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Delete…' })).toHaveCount(0)
  await page.keyboard.press('Escape')

  await book(page, 'Doomed').locator('.folder-link').click()
  await expect(rowOf(page, 'In Doomed')).toBeVisible()
  await book(page, 'Doomed').hover()
  await book(page, 'Doomed').getByRole('button', { name: 'Delete Doomed' }).click()
  await expect(page.getByRole('dialog')).toContainText('Delete the address book "Doomed" and its contacts?')
  await answerConfirm(page, 'Cancel')
  await expect(book(page, 'Doomed')).toBeVisible()
  await book(page, 'Doomed').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Delete…' }).click()
  await answerConfirm(page, 'Delete')
  await expect(book(page, 'Doomed')).toHaveCount(0)
  // the shown book is gone: back to All contacts
  await expect(page.getByRole('button', { name: 'All contacts' })).toHaveAttribute('aria-current', 'page')
  await expect(rowOf(page, 'In Default')).toBeVisible()
  expect((await jmap.cards()).map((c) => c.name.full)).toEqual(['In Default'])
})
