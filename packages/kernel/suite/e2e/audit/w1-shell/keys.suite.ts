import { expect, listRows, suiteSignIn, test } from './kit.ts'
import { stored } from './stored.ts'
import { ALICE, useSuite } from './suite.ts'

const FOLDERS = ['K005', 'K008', 'K010', 'K012', 'K020']
const ids: Record<string, string> = {}

const suite = useSuite({
  prepare: async (s) => {
    for (const name of FOLDERS) ids[name] = await s.mailbox(name)
    await s.mail([
      {
        box: 'K005',
        from: 'Bob Builder <bob@suite.test>',
        to: ['Alice <alice@suite.test>', 'Dave Lister <dave@example.net>'],
        cc: ['Carol Danvers <carol@example.org>', 'alice@suite.test'],
        subject: 'Plan for Friday',
        at: '2030-01-02T10:00:00Z',
      },
      { box: 'K008', subject: 'Delete with hash', at: '2030-01-02T10:00:00Z' },
      { box: 'K008', subject: 'Delete with Delete key', at: '2030-01-02T09:00:00Z' },
      { box: 'trash', subject: 'Already in Trash', at: '2030-01-02T08:00:00Z' },
      { box: 'junk', subject: 'Already in Junk', at: '2030-01-02T07:00:00Z' },
      { box: 'K010', subject: 'Unread to read', at: '2030-01-02T10:00:00Z', seen: false },
      { box: 'K010', subject: 'Read to unread', at: '2030-01-02T09:00:00Z' },
      { box: 'K012', subject: 'Looks like spam', at: '2030-01-02T10:00:00Z' },
    ])
  },
})

const open = async (page: import('@playwright/test').Page, folder: string) =>
  suiteSignIn(page, ALICE, `#/mailbox/${ids[folder]}`)

test('WM-KBD-005: a replies to all: the sender in To, the other recipients and Cc in Cc, without the own address', async ({
  page,
}) => {
  await open(page, 'K005')
  await expect(listRows(page)).toHaveCount(1)
  await page.keyboard.press('j')
  await page.keyboard.press('a')
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose).toBeVisible()
  await expect(compose.locator('input[name=subject]')).toHaveValue('Re: Plan for Friday')
  const to = await compose.locator('input[name=to]').inputValue()
  const cc = await compose.locator('input[name=cc]').inputValue()
  expect(to).toBe('Bob Builder <bob@suite.test>')
  expect(cc.split(',').map((a) => a.trim())).toEqual([
    'Dave Lister <dave@example.net>',
    'Carol Danvers <carol@example.org>',
  ])
  await expect(compose.getByLabel('Message')).toHaveValue(/wrote:\n> /)
})

test('WM-KBD-008: # and Delete move to Trash; in Trash and in Junk they destroy for good', async ({ page }) => {
  await open(page, 'K008')
  await page.keyboard.press('j')
  await page.keyboard.press('#')
  await expect(page.getByRole('status')).toContainText('Deleted 1 conversation')
  await expect.poll(async () => (await stored(suite))['Delete with hash']?.boxes).toEqual(['Trash'])
  await page.keyboard.press('Delete')
  await expect.poll(async () => (await stored(suite))['Delete with Delete key']?.boxes).toEqual(['Trash'])

  await page.keyboard.press('g')
  await page.keyboard.press('t')
  await expect(page.locator('[data-role=trash] .folder-link')).toHaveAttribute('aria-current', 'page')
  await expect(listRows(page).filter({ hasText: 'Already in Trash' })).toBeVisible()
  await page.locator('.row', { hasText: 'Already in Trash' }).click()
  await page.keyboard.press('#')
  await expect(page.getByRole('status')).toContainText('Deleted 1 conversation for good')
  await expect.poll(async () => 'Already in Trash' in (await stored(suite))).toBe(false)
  expect((await stored(suite))['Delete with hash']?.boxes).toEqual(['Trash'])

  const junk = (await suite.boxes()).junk as string
  await page.goto(`/webmail/#/mailbox/${junk}`)
  await page.locator('.row', { hasText: 'Already in Junk' }).click()
  await page.keyboard.press('Delete')
  await expect(page.getByRole('status')).toContainText('Deleted 1 conversation for good')
  await expect(page.getByRole('status').getByRole('button', { name: 'Undo' })).toHaveCount(0)
  await expect.poll(async () => 'Already in Junk' in (await stored(suite))).toBe(false)
})

test('WM-KBD-010: Shift+I marks read and Shift+U marks unread, on the server', async ({ page }) => {
  await open(page, 'K010')
  await expect(listRows(page).first()).toHaveClass(/unread/)
  await page.keyboard.press('j')
  await page.keyboard.press('Shift+I')
  await expect(listRows(page).nth(0)).not.toHaveClass(/unread/)
  await expect.poll(async () => (await stored(suite))['Unread to read']?.keywords).toEqual(['$seen'])
  await page.keyboard.press('j')
  await page.keyboard.press('Shift+U')
  await expect(listRows(page).nth(1)).toHaveClass(/unread/)
  await expect.poll(async () => (await stored(suite))['Read to unread']?.keywords).toEqual([])
  await page.keyboard.press('Shift+U')
  await expect.poll(async () => (await stored(suite))['Read to unread']?.keywords).toEqual([])
  await page.keyboard.press('Shift+I')
  await expect(listRows(page).nth(1)).not.toHaveClass(/unread/)
  await expect.poll(async () => (await stored(suite))['Read to unread']?.keywords).toEqual(['$seen'])
})

test('WM-KBD-012: ! reports the conversation as spam: it moves to Junk', async ({ page }) => {
  await open(page, 'K012')
  await page.keyboard.press('j')
  await page.keyboard.press('!')
  await expect(page.getByRole('status')).toContainText('Marked 1 conversation as spam')
  await expect(listRows(page)).toHaveCount(0)
  await expect.poll(async () => (await stored(suite))['Looks like spam']?.boxes).toEqual(['Junk'])
  await page.getByRole('status').getByRole('button', { name: 'Undo' }).click()
  await expect.poll(async () => (await stored(suite))['Looks like spam']?.boxes).toEqual(['K012'])
})

test('WM-KBD-020: g then c, p and f go to Calendar, Contacts and Files', async ({ page }) => {
  await open(page, 'K020')
  for (const [key, hash, label] of [
    ['c', '#/calendar', 'Search calendar'],
    ['p', '#/contacts', 'Search contacts'],
    ['f', '#/files', 'Search files'],
  ] as const) {
    await page.keyboard.press('g')
    await page.keyboard.press('i')
    await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeVisible()
    await page.keyboard.press('g')
    await page.keyboard.press(key)
    await expect(page).toHaveURL(new RegExp(`${hash}$`))
    await expect(page.getByRole('searchbox', { name: label })).toBeVisible()
  }
})
