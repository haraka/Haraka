import { expect, type Page, test } from '@playwright/test'
import { fitsPhone } from './phone.ts'
import { login, reset, rows, serverState } from './support.ts'

const LABELS = {
  invoices: { name: 'Invoices', color: 'teal', icon: 'receipt' },
  travel: { name: 'Travel', color: 'orange', icon: 'plane' },
}

test.beforeEach(async ({ request }) => reset(request, 30, { labels: LABELS }))

const drawer = (page: Page) => page.getByRole('navigation', { name: 'Folders' })

test('the reader’s More actions menu has Labels: a tap on a label puts it on the conversation', async ({
  page,
  request,
}) => {
  await login(page)
  await rows(page).first().tap()
  const bar = page.locator('article.reader').getByRole('toolbar', { name: 'Conversation actions' })
  await bar.getByRole('button', { name: 'More actions' }).tap()
  await page.getByRole('menuitem', { name: 'Labels' }).tap()
  const items = page.getByRole('menu', { name: 'Labels' }).getByRole('menuitemcheckbox')
  await expect(items).toHaveText([/Invoices/, /Travel/])
  for (const item of await items.all())
    expect((await item.boundingBox())?.height, 'a label is a 44px tap target').toBeGreaterThanOrEqual(44)
  await items.first().tap()
  await expect(page.locator('.reader-labels .label-chip')).toHaveText('Invoices')
  await expect
    .poll(async () => (await serverState(request)).emails.some((e) => e.keywords['$label.invoices'] === true))
    .toBe(true)
})

test('the folders drawer lists the labels, and a tap on one shows its list and closes the drawer', async ({
  page,
}, info) => {
  await login(page)
  await rows(page).first().tap()
  await page.locator('article.reader').getByRole('button', { name: 'More actions' }).tap()
  await page.getByRole('menuitem', { name: 'Labels' }).tap()
  await page.getByRole('menuitemcheckbox', { name: 'Invoices' }).tap()
  await page.locator('article.reader').getByRole('button', { name: 'Back' }).tap()
  await page.getByRole('banner').getByRole('button', { name: 'Folders' }).click()
  const entry = drawer(page).getByRole('button', { name: 'Invoices' })
  await expect(drawer(page).getByRole('heading', { name: 'Labels' })).toBeVisible()
  await entry.tap()
  await expect(drawer(page)).not.toBeInViewport()
  await expect(rows(page)).toHaveCount(1)
  await expect(page.getByText('Messages from every folder except Trash and Junk.')).toBeVisible()
  await fitsPhone(page, info, 'label-view', [])
})

test('Settings > Labels fits the phone, with 44px choices and fields of 16px', async ({ page }, info) => {
  await login(page)
  await page.goto('/webmail/#/settings/labels')
  const form = page.getByRole('form', { name: 'Add label' })
  await expect(form).toBeVisible()
  await fitsPhone(page, info, 'labels-settings', [
    form.getByLabel('Name'),
    form.getByRole('radio', { name: 'Violet' }).locator('..'),
    form.getByRole('radio', { name: 'Gift' }).locator('..'),
    form.getByRole('button', { name: 'Add label' }),
  ])
})
