import type { Page } from '@playwright/test'
import { expect, listRows, suiteSignIn, test } from './kit.ts'
import { ALICE, useSuite } from './suite.ts'

const seeded: { projects: string; ids: Record<string, string> } = { projects: '', ids: {} }

useSuite({
  prepare: async (s) => {
    seeded.projects = await s.mailbox('Projects')
    seeded.ids = await s.mail([
      { subject: 'Alpha plan', at: '2030-01-03T10:00:00Z', messageId: 'a@route.test' },
      { subject: 'Re: Alpha plan', at: '2030-01-03T11:00:00Z', messageId: 'b@route.test', inReplyTo: 'a@route.test' },
      { subject: 'Beta budget', at: '2030-01-02T10:00:00Z', box: 'Projects' },
      { subject: 'Gamma notes', at: '2030-01-01T10:00:00Z', box: 'Projects' },
    ])
  },
})

const apps = (page: Page) => page.getByRole('navigation', { name: 'Apps' })
const current = (page: Page, role: string) => page.locator(`[data-role=${role}] .folder-link`)

test('WM-SHL-001: the rail has Mail, Calendar, Contacts and Files; a tab opens its app and the search follows', async ({
  page,
}) => {
  await suiteSignIn(page)
  await expect(apps(page).getByRole('tab').locator('span')).toHaveText(['Mail', 'Calendar', 'Contacts', 'Files'])
  await expect(apps(page).getByRole('tab', { name: 'Mail' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeVisible()
  for (const [name, route, search] of [
    ['Calendar', /#\/calendar/, 'Search calendar'],
    ['Contacts', /#\/contacts$/, 'Search contacts'],
    ['Files', /#\/files$/, 'Search files'],
    ['Mail', /#\/$/, 'Search mail'],
  ] as const) {
    await apps(page).getByRole('tab', { name }).click()
    await expect(page).toHaveURL(route)
    await expect(apps(page).getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true')
    await expect(apps(page).locator('[role=tab][aria-selected=true]')).toHaveCount(1)
    await expect(page.getByRole('searchbox', { name: search })).toBeVisible()
    await expect(page.locator('.app-name')).toContainText(name)
  }
})

test('WM-SHL-003: the rail logo is the app icon named after the app', async ({ page }) => {
  await suiteSignIn(page)
  const logo = apps(page).getByRole('img').first()
  const alt = await logo.getAttribute('alt')
  expect(alt).toBeTruthy()
  await expect(page).toHaveTitle(alt as string)
})

test('WM-SHL-009: the Contacts search filters the cards; Escape clears it and the / chip comes back', async ({
  page,
}) => {
  await suiteSignIn(page, ALICE, '#/contacts')
  await expect(page.locator('.contacts-list[data-status=ready]')).toBeVisible()
  for (const [first, last] of [
    ['Mira', 'Quillfeather'],
    ['Nolan', 'Brightwater'],
  ] as const) {
    await page.keyboard.press('c')
    const form = page.getByRole('form', { name: 'Edit contact' })
    await form.getByLabel('First name').fill(first)
    await form.getByLabel('Last name').fill(last)
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByRole('article', { name: `${first} ${last}` })).toBeVisible()
  }
  const cards = page.locator('.card-row')
  const search = page.getByRole('searchbox', { name: 'Search contacts' })
  await expect(cards).toHaveCount(2)
  await page.keyboard.press('/')
  await expect(search).toBeFocused()
  await expect(page.locator('.search-kbd')).toHaveCount(0)
  await page.keyboard.type('quill')
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText('Mira Quillfeather')
  await page.keyboard.press('Escape')
  await expect(search).toHaveValue('')
  await expect(cards).toHaveCount(2)
  await search.blur()
  await expect(page.locator('.search-kbd')).toHaveText('/')
})

test('WM-SHL-020: every route opens its screen; an unknown one opens the Inbox; a thread link survives a reload', async ({
  page,
}) => {
  await suiteSignIn(page)
  const go = async (to: string) => {
    await page.goto(`/webmail/${to}`)
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  }
  await go('#/')
  await expect(current(page, 'inbox')).toHaveAttribute('aria-current', 'page')
  await expect(listRows(page).first()).toBeVisible()

  await go(`#/mailbox/${seeded.projects}`)
  await expect(page.locator('[data-mailbox=Projects] .folder-link')).toHaveAttribute('aria-current', 'page')
  await expect(listRows(page).locator('.subject')).toHaveText(['Beta budget', 'Gamma notes'])

  const beta = seeded.ids['Beta budget']
  await go(`#/mailbox/${seeded.projects}/thread/${beta}`)
  await expect(page.locator('.thread-subject')).toHaveText('Beta budget')
  await page.reload()
  await expect(page.locator('.thread-subject')).toHaveText('Beta budget')

  await go('#/search/Alpha')
  await expect(page.getByRole('searchbox', { name: 'Search mail' })).toHaveValue('Alpha')
  await expect(listRows(page)).toHaveCount(1)
  await expect(listRows(page).first().locator('.subject')).toContainText('Alpha plan')
  await go(`#/search/Alpha/thread/${seeded.ids['Re: Alpha plan']}`)
  await expect(page.locator('.thread-subject')).toContainText('Alpha plan')
  await expect(page.locator('.message')).toHaveCount(2)

  await go('#/settings')
  await expect(page.locator('.settings-tabs button.current')).toHaveCount(1)
  await go('#/settings/appearance')
  await expect(page.locator('.settings-tabs button.current')).toHaveText('Appearance')
  await go('#/scheduled')
  await expect(page.getByRole('region', { name: 'Scheduled' })).toBeVisible()
  await expect(page.locator('.settings-tabs')).toHaveCount(0)
  await expect(page.locator('.list-pane')).toHaveCount(0)

  await go('#/calendar/month/2026-11-15')
  await expect(page.getByRole('searchbox', { name: 'Search calendar' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Month', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.app')).toContainText('November 2026')
  await go('#/contacts')
  await expect(page.getByRole('searchbox', { name: 'Search contacts' })).toBeVisible()
  await go('#/files')
  await expect(page.getByRole('searchbox', { name: 'Search files' })).toBeVisible()
  await go('#/files/trash')
  await expect(page.getByRole('searchbox', { name: 'Search files' })).toBeVisible()
  await expect(page.locator('.app')).toContainText('Trash')
  await go('#/files/shared')
  await expect(page.getByRole('searchbox', { name: 'Search files' })).toBeVisible()

  await go('#/nonsense/at/all')
  await expect(current(page, 'inbox')).toHaveAttribute('aria-current', 'page')
  await expect(listRows(page).first()).toBeVisible()
})

test('WM-SHL-020: the address follows j, k and open without new history entries', async ({ page }) => {
  await suiteSignIn(page, ALICE, `#/mailbox/${seeded.projects}`)
  const entries = () => page.evaluate(() => history.length)
  await page.keyboard.press('j')
  await page.keyboard.press('o')
  await expect(page).toHaveURL(new RegExp(`/thread/${seeded.ids['Beta budget']}$`))
  await expect(page.locator('.thread-subject')).toHaveText('Beta budget')
  const n = await entries()
  await page.keyboard.press('j')
  await expect(page).toHaveURL(new RegExp(`/thread/${seeded.ids['Gamma notes']}$`))
  await page.keyboard.press('k')
  await expect(page).toHaveURL(new RegExp(`/thread/${seeded.ids['Beta budget']}$`))
  expect(await entries()).toBe(n)
})

test('WM-SHL-020: a link into another account that is not shared with the user does not break the app', async ({
  page,
}) => {
  await suiteSignIn(page, ALICE, '#/account/nobody')
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(page.getByRole('navigation', { name: 'Apps' })).toBeVisible()
  await page.goto('/webmail/#/')
  await expect(current(page, 'inbox')).toHaveAttribute('aria-current', 'page')
})
