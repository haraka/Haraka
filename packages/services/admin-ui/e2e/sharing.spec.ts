import { expect, test } from '@playwright/test'
import { OPERATOR, operatorApi, signIn, unique, watchErrors } from './support.ts'

test.beforeEach(async ({ page }) => signIn(page, OPERATOR.username, OPERATOR.password))

test('a shared mailbox: create without a password, give a group access, refusals, seen mode, remove', async ({
  page,
}) => {
  const errors = watchErrors(page)
  const { directory } = await operatorApi()
  const member = `${unique('member')}@admin.test`
  const team = `${unique('team')}@admin.test`
  const list = `${unique('list')}@admin.test`
  const m = await directory.createPrincipal({ name: member, emails: [member] })
  await directory.createPrincipal({ kind: 'group', name: team, emails: [team], members: [m.id] })
  await directory.createPrincipal({ kind: 'list', name: list, emails: [list], members: [m.id] })

  await page.getByRole('link', { name: 'Accounts', exact: true }).click()
  const form = page.getByRole('region', { name: 'New account' })
  await form.getByLabel('Kind').selectOption('shared')
  await expect(form.getByLabel('Password', { exact: true })).toHaveCount(0)
  await expect(form).toContainText('has no password')
  const support = `${unique('support')}@admin.test`
  await form.getByLabel('Email address').fill(support)
  await form.getByRole('button', { name: 'Create account' }).click()
  await expect(page.getByRole('heading', { level: 1, name: support })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Set password' })).toHaveCount(0)

  const card = page.getByRole('region', { name: 'Who can use this mailbox' })
  const table = card.getByRole('table', { name: 'Access' })
  await expect(table.getByRole('row').filter({ hasText: 'Everyone in the tenant' })).toContainText(
    'Can see free/busy only',
  )

  // a list is not a share target: the refusal names what is allowed
  await card.getByLabel('Person or group (address)').fill(list)
  await card.getByRole('button', { name: 'Save access' }).click()
  await expect(card.getByRole('alert')).toContainText(`${list} cannot be given access`)

  // a team mailbox: the group reads, files and replies as support@ (the defaults for a shared account)
  await card.getByLabel('Person or group (address)').fill(team)
  await expect(card.getByLabel('Mail')).toHaveValue('lrswipkte')
  await expect(card.getByLabel('Sending')).toHaveValue('as')
  await card.getByRole('button', { name: 'Save access' }).click()
  const row = table.getByRole('row').filter({ hasText: `Group ${team}` })
  await expect(row).toContainText('Can read, file and delete')
  await expect(row).toContainText('Can view')
  await expect(row).toContainText('Send as this account')

  // change: contacts too, send on behalf
  await row.getByRole('button', { name: `Change access for Group ${team}` }).click()
  await expect(card.getByRole('heading', { name: `Change access for Group ${team}` })).toBeVisible()
  await card.getByLabel('Contacts').selectOption({ label: 'Can edit' })
  await card.getByLabel('Sending').selectOption({ label: 'Send on behalf of this account' })
  await card.getByRole('button', { name: 'Save access' }).click()
  await expect(row).toContainText('Can edit')
  await expect(row).toContainText('Send on behalf of this account')

  // one unread state for the team by default; switch to per person
  await expect(card.getByLabel('Everyone shares one read/unread state')).toBeChecked()
  await card.getByLabel('Each person keeps their own read/unread state').check()
  await card.getByRole('button', { name: 'Save read/unread setting' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Saved the read/unread setting' })).toBeVisible()
  // remove
  await row.getByRole('button', { name: 'Remove' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(table.getByRole('row').filter({ hasText: team })).toHaveCount(0)
  expect(errors).toEqual([])
})

test('delegation on a person: an assistant may read mail, run the calendar and send on behalf', async ({ page }) => {
  const errors = watchErrors(page)
  const { directory } = await operatorApi()
  const boss = `${unique('boss')}@admin.test`
  const assistant = `${unique('assistant')}@admin.test`
  const b = await directory.createPrincipal({ name: boss, emails: [boss], password: 'boss-password-1' })
  await directory.createPrincipal({ name: assistant, emails: [assistant] })
  await page.goto(`/admin/#/accounts/${encodeURIComponent(b.id)}`)
  const card = page.getByRole('region', { name: 'Delegation' })
  await card.getByLabel('Person or group (address)').fill(assistant)
  await card.getByRole('button', { name: 'Save access' }).click()
  await expect(card.getByRole('alert')).toContainText('Choose some access')
  await card.getByLabel('Mail').selectOption({ label: 'Can read' })
  await card.getByLabel('Calendars').selectOption({ label: 'Can edit and respond to invitations' })
  await card.getByLabel('Sending').selectOption({ label: 'Send on behalf of this account' })
  await card.getByRole('button', { name: 'Save access' }).click()
  const row = card.getByRole('table', { name: 'Access' }).getByRole('row').filter({ hasText: assistant })
  await expect(row).toContainText('Can read')
  await expect(row).toContainText('Can edit and respond to invitations')
  await expect(row).toContainText('Send on behalf of this account')
  // the owner itself is refused plainly
  await card.getByLabel('Person or group (address)').fill(boss)
  await card.getByLabel('Mail').selectOption({ label: 'Can read' })
  await card.getByRole('button', { name: 'Save access' }).click()
  await expect(card.getByRole('alert')).toContainText('owner')
  expect(errors).toEqual([])
})
