import type { Locator, Page } from '@playwright/test'
import {
  answerText,
  bugShot,
  type Json,
  cardRows,
  contactsReady,
  expect,
  failJmap,
  Jmap,
  newUser,
  PNG,
  rowOf,
  test,
  type User,
} from './support.ts'

const editor = (page: Page) => page.getByRole('form', { name: 'Edit contact' })

async function open(
  page: Page,
  signIn: (u: User, h?: string) => Promise<void>,
  label: string,
  seed?: (j: Jmap) => Promise<void>,
) {
  const user = await newUser(label)
  const jmap = await Jmap.as(user)
  await seed?.(jmap)
  await signIn(user, '#/contacts')
  await contactsReady(page)
  return jmap
}

async function newContact(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'New contact' }).click()
  const form = editor(page)
  await expect(form).toBeVisible()
  return form
}

test('WM-CON-013: the editor focuses First name and offers name and organisation fields', async ({ page, signIn }) => {
  await open(page, signIn, 'con013')
  await page.keyboard.press('c')
  const form = editor(page)
  await expect(form.getByLabel('First name')).toBeFocused()
  await expect(form.getByLabel('Last name')).toBeVisible()
  await expect(form.getByLabel('Organisation')).toBeVisible()
  await form.getByLabel('First name').fill('Ada')
  await form.getByLabel('Last name').fill('Lovelace')
  await form.getByLabel('Organisation').fill('Analytical Engines')
  await form.getByRole('button', { name: 'Save' }).click()
  const card = page.getByRole('article', { name: 'Ada Lovelace' })
  await expect(card).toContainText('Analytical Engines')
})

test('WM-CON-014: with several writable books the editor offers Address book and the card lands in the chosen one', async ({
  page,
  signIn,
}) => {
  const jmap = await open(page, signIn, 'con014')
  // one writable book: no select (the company Directory is read-only and not offered)
  await page.keyboard.press('c')
  await expect(editor(page).getByLabel('Address book')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await editor(page).getByRole('button', { name: 'Cancel' }).click()

  const work = await jmap.createBook('Work')
  await page.reload()
  await contactsReady(page)
  const defaultBook = await jmap.defaultBook()
  // seen from "All contacts" the default book is preselected
  let form = await newContact(page)
  await expect(form.getByLabel('Address book')).toHaveValue(defaultBook)
  await expect(form.getByLabel('Address book').locator('option')).toHaveText(['Contacts', 'Work'])
  await form.getByRole('button', { name: 'Cancel' }).click()
  // the book on screen is preselected
  await page.locator('[data-book="Work"] .folder-link').click()
  form = await newContact(page)
  await expect(form.getByLabel('Address book')).toHaveValue(work)
  await form.getByLabel('First name').fill('Wanda')
  await form.getByLabel('Last name').fill('Worker')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('article', { name: 'Wanda Worker' })).toBeVisible()
  expect((await jmap.cards()).find((c) => c.name?.full === 'Wanda Worker')?.addressBookIds).toEqual({ [work]: true })
  // chosen by hand: the other book
  form = await newContact(page)
  await form.getByLabel('Address book').selectOption({ label: 'Contacts' })
  await form.getByLabel('First name').fill('Dora')
  await form.getByLabel('Last name').fill('Default')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('article', { name: 'Dora Default' })).toBeVisible()
  expect((await jmap.cards()).find((c) => c.name?.full === 'Dora Default')?.addressBookIds).toEqual({
    [defaultBook]: true,
  })
  await page.getByRole('button', { name: 'All contacts' }).click()
  await expect(cardRows(page)).toHaveCount(2)
})

test('WM-CON-015: email rows: add, type Other/Work/Home, remove; empty rows are dropped on save', async ({
  page,
  signIn,
}) => {
  const jmap = await open(page, signIn, 'con015')
  const form = await newContact(page)
  await form.getByLabel('First name').fill('Mailer')
  await form.getByRole('button', { name: 'Add email' }).click()
  await form.getByRole('button', { name: 'Add email' }).click()
  await form.getByRole('button', { name: 'Add email' }).click()
  await expect(form.getByLabel('Email 3', { exact: true })).toBeVisible()
  await expect(form.getByLabel('Email 1 type').locator('option')).toHaveText(['Other', 'Work', 'Home'])
  await form.getByLabel('Email 1', { exact: true }).fill('work@example.org')
  await form.getByLabel('Email 1 type').selectOption({ label: 'Work' })
  await form.getByLabel('Email 2', { exact: true }).fill('gone@example.org')
  await form.getByLabel('Email 3', { exact: true }).fill('home@example.org')
  await form.getByLabel('Email 3 type').selectOption({ label: 'Home' })
  // Remove on row 2 deletes that row and renumbers the next
  await form.getByLabel('Email 2', { exact: true }).locator('xpath=..').getByRole('button', { name: 'Remove' }).click()
  await expect(form.getByLabel('Email 3', { exact: true })).toHaveCount(0)
  await expect(form.getByLabel('Email 2', { exact: true })).toHaveValue('home@example.org')
  await form.getByRole('button', { name: 'Add email' }).click()
  await expect(form.getByLabel('Email 3', { exact: true })).toHaveValue('')
  await form.getByRole('button', { name: 'Save' }).click()
  const card = page.getByRole('article', { name: 'Mailer' })
  await expect(card.locator('dt', { hasText: 'Work email' })).toBeVisible()
  await expect(card.locator('dt', { hasText: 'Home email' })).toBeVisible()
  const stored = (await jmap.cards()).find((c) => c.name?.full === 'Mailer') as Json
  const emails = Object.values<Json>(stored.emails)
  expect(emails.map((e) => e.address)).toEqual(['work@example.org', 'home@example.org'])
  expect(emails[0]?.contexts).toEqual({ work: true })
  expect(emails[1]?.contexts).toEqual({ private: true })
})

test('WM-CON-016: phone rows: add, type Other/Mobile/Work/Home, remove; stored as feature or context', async ({
  page,
  signIn,
}) => {
  const jmap = await open(page, signIn, 'con016')
  const form = await newContact(page)
  await form.getByLabel('First name').fill('Caller')
  await form.getByRole('button', { name: 'Add phone' }).click()
  await form.getByRole('button', { name: 'Add phone' }).click()
  await form.getByRole('button', { name: 'Add phone' }).click()
  await expect(form.getByLabel('Phone 1 type').locator('option')).toHaveText(['Other', 'Mobile', 'Work', 'Home'])
  await form.getByLabel('Phone 1', { exact: true }).fill('+44 20 7946 0001')
  await form.getByLabel('Phone 1 type').selectOption({ label: 'Mobile' })
  await form.getByLabel('Phone 2', { exact: true }).fill('+44 20 7946 0002')
  await form.getByLabel('Phone 2 type').selectOption({ label: 'Work' })
  await form.getByLabel('Phone 3', { exact: true }).fill('+44 20 7946 0003')
  await form.getByLabel('Phone 3 type').selectOption({ label: 'Home' })
  await form.getByLabel('Phone 3', { exact: true }).locator('xpath=..').getByRole('button', { name: 'Remove' }).click()
  await expect(form.getByLabel('Phone 3', { exact: true })).toHaveCount(0)
  await form.getByRole('button', { name: 'Save' }).click()
  const card = page.getByRole('article', { name: 'Caller' })
  await expect(card.locator('dt', { hasText: 'Mobile phone' })).toBeVisible()
  await expect(card.locator('dt', { hasText: 'Work phone' })).toBeVisible()
  await expect(card.getByRole('link', { name: '+44 20 7946 0001' }).first()).toHaveAttribute(
    'href',
    'tel:+442079460001',
  )
  const stored = (await jmap.cards()).find((c) => c.name?.full === 'Caller') as Json
  const phones = Object.values<Json>(stored.phones)
  expect(phones).toHaveLength(2)
  expect(phones[0]?.features).toMatchObject({ mobile: true })
  expect(phones[1]?.contexts).toEqual({ work: true })
})

test('WM-CON-017: postal address: five fields, shown as lines; remove; blank rows are dropped', async ({
  page,
  signIn,
}) => {
  const jmap = await open(page, signIn, 'con017')
  const form = await newContact(page)
  await form.getByLabel('First name').fill('Postal')
  await form.getByRole('button', { name: 'Add address' }).click()
  await form.getByRole('button', { name: 'Add address' }).click()
  await form.getByRole('button', { name: 'Add address' }).click()
  await form.getByLabel('Street 1').fill('1 High Street')
  await form.getByLabel('City 1').fill('London')
  await form.getByLabel('Region 1').fill('Greater London')
  await form.getByLabel('Postcode 1').fill('N1 1AA')
  await form.getByLabel('Country 1').fill('UK')
  await form.getByLabel('Street 2').fill('to be removed')
  // row 2 goes; row 3 stays blank and is dropped on save
  await form
    .getByLabel('Street 2')
    .locator('xpath=ancestor::div[contains(@class,"address-form")]')
    .getByRole('button', { name: 'Remove address' })
    .click()
  await expect(form.getByLabel('Street 3')).toHaveCount(0)
  await form.getByRole('button', { name: 'Save' }).click()
  const card = page.getByRole('article', { name: 'Postal' })
  await expect(card.locator('.address')).toHaveCount(1)
  await expect(card.locator('.address')).toHaveText('1 High Street\nN1 1AA London\nGreater London\nUK')
  const stored = (await jmap.cards()).find((c) => c.name?.full === 'Postal') as Json
  expect(Object.keys(stored.addresses)).toHaveLength(1)
})

test('WM-CON-018: the Notes field is saved and shown on the card', async ({ page, signIn }) => {
  const jmap = await open(page, signIn, 'con018')
  const form = await newContact(page)
  await form.getByLabel('First name').fill('Noted')
  await form.getByLabel('Notes').fill('Met at the conference\nLikes jazz')
  await form.getByRole('button', { name: 'Save' }).click()
  const card = page.getByRole('article', { name: 'Noted' })
  await expect(card.locator('dt', { hasText: 'Notes' })).toBeVisible()
  await expect(card.locator('.note')).toContainText('Met at the conference')
  await expect(card.locator('.note')).toContainText('Likes jazz')
  const stored = (await jmap.cards()).find((c) => c.name?.full === 'Noted') as Json
  expect(Object.values<Json>(stored.notes)[0]?.note).toBe('Met at the conference\nLikes jazz')
})

test('WM-CON-019: a photo shows a preview and then on the card; a text file is refused', async ({ page, signIn }) => {
  const jmap = await open(page, signIn, 'con019')
  const form = await newContact(page)
  await form.getByLabel('First name').fill('Pictured')
  await form
    .getByLabel('Photo')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a picture') })
  await expect(form.getByRole('alert')).toHaveText('A photo must be an image')
  await expect(form.locator('.photo-row img')).toHaveCount(0)
  await form.getByLabel('Photo').setInputFiles({ name: 'p.png', mimeType: 'image/png', buffer: PNG })
  const preview = form.locator('.photo-row img.avatar')
  await expect(preview).toHaveAttribute('width', '48')
  await expect(preview).toHaveAttribute('src', /^blob:/)
  await form.getByRole('button', { name: 'Save' }).click()
  const card = page.getByRole('article', { name: 'Pictured' })
  await expect(card.locator('img.avatar.photo')).toHaveAttribute('src', /^data:image\/png;base64,/)
  const stored = (await jmap.cards()).find((c) => c.name?.full === 'Pictured') as Json
  expect(Object.values<Json>(stored.media)[0]).toMatchObject({ kind: 'photo', mediaType: 'image/png' })
})

test('WM-CON-020: Remove photo deletes the photo on save', async ({ page, signIn }) => {
  const jmap = await open(page, signIn, 'con020')
  const form = await newContact(page)
  await form.getByLabel('First name').fill('Faceless')
  await form.getByLabel('Photo').setInputFiles({ name: 'p.png', mimeType: 'image/png', buffer: PNG })
  await form.getByRole('button', { name: 'Save' }).click()
  const card = page.getByRole('article', { name: 'Faceless' })
  await expect(card.locator('img.avatar.photo')).toBeVisible()
  await card.getByRole('button', { name: 'Edit' }).click()
  await expect(form.getByText('Choose a photo')).toBeVisible()
  await form.getByRole('button', { name: 'Remove photo' }).click()
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(card.locator('img.avatar.photo')).toHaveCount(0)
  await expect(card.locator('.avatar')).toHaveText('F')
  const stored = (await jmap.cards()).find((c) => c.name?.full === 'Faceless') as Json
  expect(stored.media ?? null).toBeNull()
})

test('WM-CON-020: the photo link reads "Add a photo" when there is none', async ({ page, signIn }) => {
  test.fail(
    true,
    'BUG w5-contacts-02: a new contact\'s photo link reads "Choose a photo"; "Add a photo" shows only after Remove photo',
  )
  await open(page, signIn, 'con020b')
  const form = await newContact(page)
  await bugShot(page, 'w5-contacts-02', () => expect(form.getByText('Add a photo')).toBeVisible({ timeout: 3000 }))
})

test("WM-CON-019: the photo field shows one link, not the browser's raw file control", async ({ page, signIn }) => {
  test.fail(
    true,
    'BUG w5-contacts-05: the editor shows the native Choose File / No file chosen control under the photo link (no .file-pick style)',
  )
  await open(page, signIn, 'con019b')
  const form = await newContact(page)
  await bugShot(page, 'w5-contacts-05', () =>
    expect(form.locator('.file-pick input[type=file]')).toBeHidden({ timeout: 3000 }),
  )
})

test('WM-CON-021: saving with nothing entered says what is needed and creates nothing', async ({ page, signIn }) => {
  const jmap = await open(page, signIn, 'con021')
  const form = await newContact(page)
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByRole('alert')).toHaveText('Enter a name, an organisation or an email address')
  await expect(form).toBeVisible()
  expect(await jmap.cards()).toEqual([])
  // an organisation alone is enough
  await form.getByLabel('Organisation').fill('Acme')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('article', { name: 'Acme' })).toBeVisible()
})

test('WM-CON-022: an invalid email is named in the error; several are listed together', async ({ page, signIn }) => {
  const jmap = await open(page, signIn, 'con022')
  const form = await newContact(page)
  await form.getByLabel('First name').fill('Typo')
  await form.getByRole('button', { name: 'Add email' }).click()
  await form.getByLabel('Email 1', { exact: true }).fill('not-an-address')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByRole('alert')).toHaveText('Not an email address: not-an-address')
  await form.getByRole('button', { name: 'Add email' }).click()
  await form.getByLabel('Email 2', { exact: true }).fill('also bad')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByRole('alert')).toHaveText('Not an email address: not-an-address and also bad')
  expect(await jmap.cards()).toEqual([])
  await form.getByLabel('Email 1', { exact: true }).fill('ok@example.org')
  await form.getByLabel('Email 2', { exact: true }).fill('ok2@example.org')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('article', { name: 'Typo' })).toBeVisible()
})

test('WM-CON-024: Enter in a field saves; a server refusal is shown in the form and Save works again', async ({
  page,
  signIn,
  noise,
}) => {
  const jmap = await open(page, signIn, 'con024')
  let form = await newContact(page)
  await form.getByLabel('First name').fill('Enter')
  await form.getByLabel('Last name').fill('Key')
  await form.getByLabel('Last name').press('Enter')
  await expect(page.getByRole('article', { name: 'Enter Key' })).toBeVisible()
  expect((await jmap.cards()).map((c) => c.name?.full)).toEqual(['Enter Key'])

  noise.allow(/./)
  await failJmap(page, 'ContactCard/set')
  form = await newContact(page)
  await form.getByLabel('First name').fill('Refused')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByRole('alert')).toContainText(/made to fail by the test|serverFail/)
  await expect(form.getByRole('button', { name: 'Save' })).toBeEnabled()
  await page.unrouteAll({ behavior: 'wait' })
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('article', { name: 'Refused' })).toBeVisible()
})

test('WM-CON-025: Cancel leaves the editor without saving, for a new and for an existing card', async ({
  page,
  signIn,
}) => {
  const jmap = await open(page, signIn, 'con025', async (j) => {
    await j.createCard({
      name: {
        full: 'Keep Me',
        components: [
          { kind: 'given', value: 'Keep' },
          { kind: 'surname', value: 'Me' },
        ],
      },
    })
  })
  let form = await newContact(page)
  await form.getByLabel('First name').fill('Discarded')
  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(form).toHaveCount(0)
  await expect(page.locator('.empty-reader')).toBeVisible()
  await expect(rowOf(page, 'Discarded')).toHaveCount(0)

  await rowOf(page, 'Keep Me').click()
  await page.getByRole('article', { name: 'Keep Me' }).getByRole('button', { name: 'Edit' }).click()
  form = editor(page)
  await form.getByLabel('First name').fill('Changed')
  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('article', { name: 'Keep Me' })).toBeVisible()
  expect((await jmap.cards()).map((c) => c.name?.full)).toEqual(['Keep Me'])
})

test('WM-CON-012: c opens the editor once and types a letter c inside a field', async ({ page, signIn }) => {
  await open(page, signIn, 'con012')
  await page.keyboard.press('c')
  const form = editor(page)
  await expect(form.getByLabel('First name')).toBeFocused()
  await page.keyboard.type('Cc')
  await expect(form.getByLabel('First name')).toHaveValue('Cc')
  await expect(editor(page)).toHaveCount(1)
  // with focus outside any field (the form itself is open) c does nothing more
  await page.locator('.contact-pane').click({ position: { x: 5, y: 5 } })
  await page.keyboard.press('c')
  await expect(editor(page)).toHaveCount(1)
  await expect(form.getByLabel('First name')).toHaveValue('Cc')
  // an open dialog also swallows c
  await form.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'New address book' }).click()
  await page.getByRole('dialog').getByRole('textbox').press('c')
  await expect(page.getByRole('dialog').getByRole('textbox')).toHaveValue('c')
  await expect(editor(page)).toHaveCount(0)
  await answerText(page, 'Shortcuts', 'Create')
})
