import { expect } from '@playwright/test'
import { serverTest, signIn } from './support/ops.ts'

const { test, suite } = serverTest({})

test('P-14: Refresh on the Dashboard reads the Storage card and the to-do counts again', async ({
  page,
  browserName,
}) => {
  await signIn(page, suite().url, browserName)
  await expect(page.getByRole('list', { name: 'Storage jobs' })).toBeVisible()
  const storage = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/v1/store/maintenance')
  const todo = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/v1/todo')
  await page.getByRole('button', { name: 'Refresh' }).click()
  await Promise.all([storage, todo])
})
