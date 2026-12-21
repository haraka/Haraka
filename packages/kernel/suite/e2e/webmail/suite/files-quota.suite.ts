import { expect, test } from '@playwright/test'
import { assertWcagContrast } from '../support.ts'
import { Api, openFiles, rowNamed, sandbox, shot, smallUser } from '../files-support.ts'

test.use({ serviceWorkers: 'block' })

// A user whose storage pool is 2 MiB, shared by mail and files (DECISIONS 2): Quota/get has one octets object
// naming Email and FileNode, and a write over it is `overQuota`.

const upload = (page: import('@playwright/test').Page, name: string, buffer: Buffer) =>
  page.locator('.files-list input[type=file]').setInputFiles({ name, mimeType: 'application/octet-stream', buffer })

test('the quota meter shows used and limit; near 90% a banner warns; at 100% uploads fail with a message', async ({
  page,
  browserName,
}) => {
  const user = await smallUser()
  const dave = await Api.as(user)
  const box = await sandbox(dave, 'quota')
  await openFiles(page, browserName, box.hash, user)
  const meter = page.locator('.files-sidebar .quota')
  await expect(meter).toContainText('of 2.0 MB used')
  await expect(page.getByText('Your storage is almost full')).toHaveCount(0)
  await dave.put(box.id, 'chunk1.bin', Api.bytes(1_900_000))
  await page.reload()
  await expect(page.getByText('Your storage is almost full.')).toBeVisible()
  await shot(page, 'quota-near')
  await assertWcagContrast(page, 'files-quota-near')
  await expect(page.getByRole('button', { name: 'empty the Trash' })).toBeVisible()
  await dave.put(box.id, 'chunk2.bin', Api.bytes(197_152))
  await page.reload()
  await expect(page.getByText('Your storage is full.')).toBeVisible()
  await shot(page, 'quota-full')
  await assertWcagContrast(page, 'files-quota-full')
  await upload(page, 'nope.bin', Buffer.alloc(10_000))
  await expect(page.getByRole('dialog', { name: 'Not enough storage' })).toBeVisible()
  await page.getByRole('dialog', { name: 'Not enough storage' }).getByRole('button', { name: 'Cancel' }).click()
  await expect(rowNamed(page, 'nope.bin')).toHaveCount(0)
})

test('changes made while the push stream was down move the meter after it reconnects', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'WebKit runs without the push stream')
  const user = await smallUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'quota resync')
  await openFiles(page, browserName, box.hash, user)
  const quota = page.locator('.files-sidebar .quota')
  const before = await quota.textContent()
  const leaveAndReturn = () =>
    page.evaluate(() => {
      dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
  await page.route('**/jmap/eventsource*', (route) => route.abort())
  await leaveAndReturn()
  await a.put(box.id, 'while-away.bin', Api.bytes(300_000), 'application/octet-stream')
  await page.unroute('**/jmap/eventsource*')
  await leaveAndReturn()
  await expect(quota).not.toHaveText(before ?? '')
})
