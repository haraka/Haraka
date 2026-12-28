import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect } from '@playwright/test'
import { openView, serverTest, unique } from './support/ops.ts'

const { test, suite } = serverTest({})

test('P-12: invalid import lines show in the Import card, one line each, and no error shows under Add', async ({
  page,
}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g5-sup-'))
  const file = path.join(dir, 'bad.csv')
  fs.writeFileSync(file, 'target,reason\ngood@example.net,bounce\nnodot,bounce\nalso-nodot,bounce\n')
  await openView(page, suite(), 'suppression')
  await page.getByRole('search', { name: 'Suppression filter' }).getByLabel('Tenant').fill(unique('t'))
  await page.getByRole('search', { name: 'Suppression filter' }).getByRole('button', { name: 'Show' }).click()
  const imports = page.getByRole('region', { name: 'Import CSV' })
  await imports.getByLabel('CSV file').setInputFiles(file)
  await imports.getByRole('button', { name: 'Import' }).click()
  const problem = imports.getByRole('alert')
  await expect(problem).toContainText('Line 3: nodot')
  await expect(problem.locator('div')).toHaveCount(2)
  await expect(page.getByRole('region', { name: 'Suppress an address' }).getByRole('alert')).toHaveCount(0)
  // the next import starts clean
  fs.writeFileSync(file, 'target,reason\nfine@example.net,bounce\n')
  await imports.getByLabel('CSV file').setInputFiles(file)
  await imports.getByRole('button', { name: 'Import' }).click()
  await expect(page.getByRole('status').filter({ hasText: '1 entry added' })).toBeVisible()
  await expect(problem).toHaveCount(0)
})
