import { expect, test } from '@playwright/test'
import { fitsPhone, suiteLogin } from '../phone.ts'

// alice's rules belong to webmail.filters.ts
const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }

test.use({ serviceWorkers: 'block' })

test('filters: the rule editor fits a phone', async ({ page, browserName }, info) => {
  await suiteLogin(page, browserName, BOB)
  await page.goto('/webmail/#/settings/filters')
  const rules = page.getByRole('form', { name: 'Filter rules' })
  await rules.getByRole('button', { name: 'Add rule' }).click()
  const rule = rules.getByRole('group', { name: 'Rule 1' })
  await rule.getByRole('button', { name: 'Add condition' }).click()
  await expect(rule.getByLabel('Condition', { exact: true })).toHaveCount(2)
  await fitsPhone(page, info, 'filters', [
    rule.getByLabel('Match', { exact: true }),
    rule.getByLabel('Condition', { exact: true }).first(),
    rule.getByLabel('Value', { exact: true }).first(),
    rule.getByLabel('Folder', { exact: true }),
    rule.getByRole('button', { name: 'Add action' }),
    rules.getByRole('button', { name: 'Add rule' }),
    rules.getByRole('button', { name: 'Save and turn on' }),
  ])
})
