import { suiteLogin } from '../../webmail/phone.ts'
import { delegate, delegations, expect, newUser, people, test } from './support.ts'

// WebKit gets its session cookie by hand (suiteLogin) and the worker is blocked so the routes see every request
test.use({ serviceWorkers: 'block', expectedErrors: [/Blocked by Web Inspector/] })

test('WM-NTF-005: the Home Screen app of an iPhone gets the button, not the Home Screen text', async ({
  page,
  browserName,
}) => {
  // the app opened from the Home Screen: display-mode standalone, with Push there
  await page.addInitScript(() => {
    const matches = window.matchMedia.bind(window)
    window.matchMedia = (query: string) =>
      query.includes('display-mode: standalone')
        ? Object.assign(matches('all'), { matches: true, media: query })
        : matches(query)
    if (!('PushManager' in window))
      Object.defineProperty(window, 'PushManager', { configurable: true, value: class {} })
    if (!('Notification' in window))
      Object.defineProperty(window, 'Notification', {
        configurable: true,
        value: Object.assign(class {}, { permission: 'default', requestPermission: async () => 'default' }),
      })
  })
  await suiteLogin(page, browserName, await newUser('ntf'), '#/settings/notifications')
  const card = page.locator('.settings-body .card')
  await expect(card.getByRole('button', { name: 'Turn on notifications' })).toBeVisible()
  await expect(card.getByText('Home Screen')).toHaveCount(0)
})

test('WM-NTF-001: on a phone the Notifications tab fits the screen', async ({ page, browserName }) => {
  await suiteLogin(page, browserName, await newUser('ntf'), '#/settings/notifications')
  await expect(page.locator('.settings-body .card').getByRole('heading', { name: 'Notifications' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('WM-DLG-011: on a phone a delegate is added in a dialog that fits and the row shows the levels', async ({
  page,
  browserName,
}) => {
  const { owner, other } = await people()
  await suiteLogin(page, browserName, owner, '#/settings/delegation')
  await page.getByRole('button', { name: 'Add a delegate' }).click()
  const add = page.getByRole('dialog', { name: 'Add a delegate' })
  await add.getByLabel('Find a person').fill(other.username)
  await add.getByRole('button', { name: other.username }).click()
  const dlg = page.getByRole('dialog', { name: `Delegate: ${other.username}` })
  await dlg.getByLabel('Calendars').selectOption({ label: 'Can edit' })
  await dlg.getByLabel('Sending').selectOption({ label: 'Can send as me' })
  await expect(dlg.getByRole('button', { name: 'Save' })).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await dlg.getByRole('button', { name: 'Save' }).click()
  await expect(dlg).toHaveCount(0)
  await expect(page.getByText(`Saved ${other.username}`)).toBeVisible()
  expect(await delegations(owner)).toMatchObject([{ rights: { mailbox: 'lrs', calendar: 'lrswite012' }, send: 'as' }])
})

test('WM-DLG-001: on a phone a page load on the Delegation tab lists the delegates', async ({ page, browserName }) => {
  test.fail(true, 'BUG w10-notif-04: a page load on the Delegation tab shows "connect() first" and Loading… for good')
  const { owner, other } = await people()
  await delegate(owner, other, { mailbox: 'lrs' }, 'as')
  await suiteLogin(page, browserName, owner, '#/settings/delegation')
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(
    page.getByRole('table', { name: 'Delegates' }).getByRole('row').filter({ hasText: other.username }),
  ).toBeVisible()
})
