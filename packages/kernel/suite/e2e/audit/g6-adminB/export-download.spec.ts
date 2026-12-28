import fs from 'node:fs'
import { expect } from '@playwright/test'
import { appendMessage, newAccount, openView, serverTest } from '../a4-ops/support/ops.ts'

const { test, suite } = serverTest({})

test('P-10: a finished export offers a download of its files, for operators only, and the download is audited', async ({
  page,
}) => {
  const user = await newAccount(suite().url, 'dl')
  for (const i of [0, 1]) await appendMessage(suite(), user.name, 'INBOX', { subject: `export mail ${i}` })
  await openView(page, suite(), 'retention')
  const exports = page.getByRole('region', { name: 'Exports' })
  await exports.getByLabel('Account (login or address)').fill(user.name)
  await exports.getByRole('button', { name: 'Export' }).click()
  const row = exports.getByRole('table', { name: 'Mailbox exports' }).locator('tbody tr').filter({ hasText: user.name })
  await expect(async () => {
    await exports.getByRole('button', { name: 'Refresh' }).click()
    await expect(row.locator('td').nth(0)).toHaveText('done', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })

  const link = row.getByRole('link', { name: 'Download as a tar archive' })
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()])
  expect(download.suggestedFilename()).toMatch(/^export-.+\.tar$/)
  const file = await download.path()
  const tar = fs.readFileSync(file)
  expect(tar.subarray(257, 262).toString()).toBe('ustar')
  expect(tar.toString('latin1')).toContain('manifest.json')
  expect(tar.toString('latin1').match(/export mail \d/g)).toHaveLength(2)

  const href = (await link.getAttribute('href')) as string
  const anonymous = await fetch(new URL(href, suite().url), { headers: { 'x-forwarded-for': '203.0.113.9' } })
  expect(anonymous.status).toBe(401)
  await page.reload()
  await expect(page.getByRole('region', { name: 'Audit trail' })).toContainText('export-download')
})
