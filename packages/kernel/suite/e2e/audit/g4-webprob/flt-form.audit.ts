import { expect, test } from '@playwright/test'
import { suiteLogin } from '../../webmail/phone.ts'

test.use({ serviceWorkers: 'block' })

const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }

async function openRules(page: import('@playwright/test').Page, browserName: string) {
  await suiteLogin(page, browserName, ALICE, '#/settings/filters')
  const form = page.getByRole('form', { name: 'Filter rules' })
  await expect(form).toBeVisible()
  const saves: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && (r.postData() ?? '').includes('SieveScript/set')) saves.push(r.postData() ?? '')
  })
  return { form, saves }
}

test('D6: a condition with no value is refused before anything is saved', async ({ page, browserName }) => {
  const { form, saves } = await openRules(page, browserName)
  await form.getByRole('button', { name: 'Add rule' }).click()
  const rule = form.getByRole('group', { name: 'Rule 1' })
  await rule.getByLabel('Action', { exact: true }).selectOption({ label: 'Delete for ever' })
  await form.getByRole('button', { name: 'Save and turn on' }).click()
  await expect(rule.getByLabel('Value')).toBeFocused()
  expect(await rule.getByLabel('Value').evaluate((el: HTMLInputElement) => el.validity.valueMissing)).toBe(true)
  expect(saves).toEqual([])
})

test('D7: a forward address is required', async ({ page, browserName }) => {
  const { form, saves } = await openRules(page, browserName)
  await form.getByRole('button', { name: 'Add rule' }).click()
  const rule = form.getByRole('group', { name: 'Rule 1' })
  await rule.getByLabel('Value').fill('invoice')
  await rule.getByLabel('Action', { exact: true }).selectOption({ label: 'Forward to' })
  await form.getByRole('button', { name: 'Save and turn on' }).click()
  await expect(rule.getByLabel('Forward address')).toBeFocused()
  expect(saves).toEqual([])
})

test('D12: the buttons of a script row name the script', async ({ page, browserName }) => {
  const { form } = await openRules(page, browserName)
  await form.getByRole('button', { name: 'Add rule' }).click()
  await form.getByRole('group', { name: 'Rule 1' }).getByLabel('Value').fill('invoice')
  await form.getByRole('button', { name: 'Save and turn on' }).click()
  const row = page.getByRole('table', { name: 'Filter scripts' }).getByRole('row').first()
  await expect(row.getByRole('button', { name: 'Edit webmail-filters' })).toBeVisible()
  await expect(row.getByRole('button', { name: 'Turn off webmail-filters' })).toBeVisible()
  await expect(row.getByRole('button', { name: 'Delete webmail-filters' })).toBeDisabled()
  await row.getByRole('button', { name: 'Turn off webmail-filters' }).click()
  await expect(row.getByRole('button', { name: 'Turn on webmail-filters' })).toBeVisible()
  await row.getByRole('button', { name: 'Delete webmail-filters' }).click()
  await expect(row).toHaveCount(0)
})
