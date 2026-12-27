import { expect, test } from '@playwright/test'
import { OPERATOR, operatorApi, person, signIn, unique, watchErrors } from './support.ts'

/**
 * No LDAP directory runs in the harness. These two tests rewrite the API's answers (page.route) so that a real group
 * and a real account look like an LDAP principal: they show what the page does with such a principal, not what the
 * server answers for one.
 */
const LDAP_ID = 'ldap:cn=staff,dc=example,dc=test'

test('AD-GRP-010 (page half, API rewritten): a group from a read-only directory has no add, remove or delete controls', async ({
  page,
}) => {
  const errors = watchErrors(page)
  const { directory } = await operatorApi()
  const member = await person('ro-member')
  const name = `${unique('ro')}@admin.test`
  const group = await directory.createPrincipal({ kind: 'group', name, emails: [name], members: [member.id] })
  const ldap = { ...group, id: LDAP_ID }
  await page.route(`**/api/v1/directory/principals/${encodeURIComponent(LDAP_ID)}`, (route) =>
    route.fulfill({ json: ldap }),
  )
  await page.route(`**/api/v1/directory/principals/${encodeURIComponent(LDAP_ID)}/members`, (route) =>
    route.fulfill({ json: { items: [member] } }),
  )
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/groups/${encodeURIComponent(LDAP_ID)}`)
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
  const members = page.getByRole('table', { name: 'Members' })
  await expect(members).toContainText(member.name)
  await expect(members.getByRole('columnheader')).toHaveText(['Member', 'Kind'])
  await expect(page.getByRole('button', { name: /^Remove/ })).toHaveCount(0)
  await expect(page.getByLabel('Add member by address')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add member' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Delete/ })).toHaveCount(0)
  expect(errors).toEqual([])
  await directory.deletePrincipal(group.id)
})

test('AD-ACC-020 (page half, API rewritten): a refused edit of a read-only directory says so', async ({ page }) => {
  const user = await person('ro-user')
  await page.route(`**/api/v1/directory/principals/${encodeURIComponent(user.id)}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    await route.fulfill({
      status: 405,
      contentType: 'application/problem+json',
      body: JSON.stringify({ type: 'read-only-directory', status: 405 }),
    })
  })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/accounts/${encodeURIComponent(user.id)}`)
  const profile = page.getByRole('region', { name: 'Profile' })
  await profile.getByLabel('Display name').fill('Changed')
  await profile.getByRole('button', { name: 'Save' }).click()
  await expect(profile.getByRole('alert')).toHaveText(
    'The directory is read-only (LDAP); change this in the directory itself.',
  )
})
