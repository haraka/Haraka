import { expect, type Page, test } from '@playwright/test'
import { fitsPhone } from './phone.ts'
import { login, reset, rows } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const topBar = (page: Page) => page.getByRole('banner')

test('the viewport is the device width, reaches into the safe areas and still lets the user zoom', async ({ page }) => {
  await page.goto('/webmail/')
  const viewport = await page.locator('meta[name=viewport]').getAttribute('content')
  expect(viewport).toContain('width=device-width')
  expect(viewport).toContain('viewport-fit=cover')
  expect(viewport).not.toMatch(/maximum-scale|user-scalable/)
})

test('list: a top bar with folders, search and compose; rows fit the width', async ({ page, request }, info) => {
  await request.post('/__test/deliver', { data: { subject: `A long subject ${'word '.repeat(30)}` } })
  await login(page)
  const bar = topBar(page)
  const row = rows(page).first()
  await fitsPhone(page, info, 'list', [
    bar.getByRole('button', { name: 'Folders' }),
    bar.getByRole('searchbox', { name: 'Search mail' }),
    bar.getByRole('button', { name: 'Compose' }),
    bar.getByRole('button', { name: /^Account / }),
    page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Archive' }),
    page.getByRole('tab', { name: 'All' }),
    row.getByRole('button', { name: 'Select' }),
  ])
  await expect(page.locator('.count-pill')).toBeInViewport({ ratio: 1 })
  const width = page.viewportSize()?.width ?? 0
  for (const part of ['.from', 'time', '.subject']) {
    const box = await row.locator(part).boundingBox()
    expect(box?.x).toBeGreaterThanOrEqual(0)
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width)
  }
  const subject = await row.locator('.subject').evaluate((e) => ({
    cut: e.scrollWidth > e.clientWidth,
    overflow: getComputedStyle(e).textOverflow,
  }))
  expect(subject).toEqual({ cut: true, overflow: 'ellipsis' })
  await bar.getByRole('button', { name: 'Compose' }).click()
  await expect(page.getByRole('region', { name: 'Compose' })).toBeVisible()
})

test('folders: a drawer over the list that closes on a pick', async ({ page }, info) => {
  await login(page)
  const drawer = page.getByRole('navigation', { name: 'Folders' })
  await expect(drawer).not.toBeInViewport()
  await topBar(page).getByRole('button', { name: 'Folders' }).click()
  await fitsPhone(page, info, 'folders', [
    drawer.getByRole('button', { name: 'Compose' }),
    drawer.locator('[data-role=inbox] .folder-link'),
    drawer.locator('[data-role=archive] .folder-link'),
  ])
  await drawer.locator('[data-role=archive] .folder-link').click()
  await expect(drawer).not.toBeInViewport()
})

test('reader: full screen with Back; a long subject wraps', async ({ page, request }, info) => {
  await request.post('/__test/deliver', { data: { subject: `Unbroken ${'x'.repeat(120)}` } })
  await login(page)
  await rows(page).first().click()
  const bar = page.getByRole('toolbar', { name: 'Conversation actions' })
  await expect(page.locator('.thread-subject')).toBeVisible()
  await expect(topBar(page)).toBeHidden()
  await fitsPhone(page, info, 'reader', [
    bar.getByRole('button', { name: 'Back' }),
    bar.getByRole('button', { name: 'Archive' }),
    bar.getByRole('button', { name: 'Next conversation' }),
    page.locator('.reply-bar').getByRole('button', { name: 'Reply', exact: true }),
  ])
  await expect(page.locator('.thread-subject')).toBeInViewport({ ratio: 1 })
  await bar.getByRole('button', { name: 'Back' }).click()
  await expect(topBar(page)).toBeVisible()
  await expect(rows(page).first()).toBeInViewport()
})

test('compose: full screen with Close first; fields big enough not to zoom', async ({ page }, info) => {
  await login(page)
  await topBar(page).getByRole('button', { name: 'Compose' }).click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(topBar(page)).toBeHidden()
  await fitsPhone(page, info, 'compose', [
    compose.getByRole('button', { name: 'Close' }),
    compose.getByRole('combobox', { name: 'To' }),
    compose.getByRole('textbox', { name: 'Subject' }),
    compose.getByRole('button', { name: 'Send', exact: true }),
    compose.getByRole('button', { name: 'Attach' }),
  ])
  const close = await compose.getByRole('button', { name: 'Close' }).boundingBox()
  expect(close?.x).toBeLessThan(100)
  await compose.getByRole('button', { name: 'Close' }).click()
  await expect(rows(page).first()).toBeInViewport()
})

test('settings: every tab on screen, the form fits', async ({ page }, info) => {
  await login(page)
  await page.goto('/webmail/#/settings')
  const tabs = page.locator('.settings-tabs')
  await fitsPhone(page, info, 'settings', [
    topBar(page).getByRole('button', { name: 'Folders' }),
    tabs.getByRole('button', { name: 'Identities & signatures' }),
    tabs.getByRole('button', { name: 'Filters' }),
    tabs.getByRole('button', { name: 'Back to mail' }),
    page.getByRole('button', { name: 'Save' }),
  ])
})
