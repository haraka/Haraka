import { suiteLogin } from '../../webmail/phone.ts'
import { expect, test } from './kit.ts'
import { ALICE, useSuite } from './suite.ts'

useSuite()
test.use({ serviceWorkers: 'block' })

const bar = (page: import('@playwright/test').Page) => page.getByRole('banner')

test('WM-SHL-012: New in the Files top bar offers Upload and New folder, and is off in Trash and Shared', async ({
  page,
  browserName,
  problems,
}) => {
  // WebKit's inspector blocks the endless push stream
  problems.allow.push(/eventsource/)
  await suiteLogin(page, browserName, ALICE, '#/files')
  const add = bar(page).getByRole('button', { name: 'New' })
  await expect(add).toBeEnabled()
  await expect(add).toHaveAttribute('aria-haspopup', 'menu')
  await add.click()
  await expect(page.getByRole('menu', { name: 'New' }).getByRole('menuitem')).toHaveText(['Upload files', 'New folder'])
  if (browserName === 'chromium') {
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('menuitem', { name: 'Upload files' }).click()
    expect(await chooser).toBeTruthy()
  } else await page.keyboard.press('Escape')
  await add.click()
  await page.getByRole('menuitem', { name: 'New folder' }).click()
  const name = page.getByLabel('Folder name')
  await expect(name).toBeFocused()
  await name.fill('From the phone')
  await page.keyboard.press('Enter')
  await expect(page.locator('.files-row[aria-label^="From the phone,"]')).toBeVisible()

  for (const hash of ['#/files/trash', '#/files/shared']) {
    await page.evaluate((h) => {
      location.hash = h
    }, hash)
    await expect(page).toHaveURL(new RegExp(`${hash}$`))
    await expect(add).toBeDisabled()
  }
  await page.evaluate(() => {
    location.hash = '#/files'
  })
  await expect(add).toBeEnabled()
})
