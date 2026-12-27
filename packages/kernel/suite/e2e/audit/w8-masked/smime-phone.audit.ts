import { expectFitsWidth } from '../../support/screen-text.ts'
import { fitsPhone } from '../../webmail/phone.ts'
import path from 'node:path'
import {
  banner,
  composer,
  EVIDENCE,
  expect,
  importEml,
  importOwn,
  openMessage,
  signIn,
  test,
  trustRoot,
  userOf,
} from './support.ts'

/** The S/MIME screens on the iphone and android projects. */

test('WM-SMI-037: compose options and reader banner fit a phone', async ({ page, browserName }, info) => {
  test.setTimeout(150_000)
  const name = info.project.name === 'iphone' ? 's37' : 's38'
  const user = userOf(name)
  await signIn(page, browserName, user, '#/settings/smime')
  await importOwn(page, name)
  await trustRoot(page)
  await importEml(user, 'valid.eml')

  await test.step('WM-SMI-021: compose options', async () => {
    await page.goto('/webmail/#/')
    await composer(page)
    const compose = page.getByRole('region', { name: 'Compose' })
    const options = compose.getByRole('group', { name: 'S/MIME' })
    await expect(options.getByRole('checkbox', { name: 'Encrypt' })).toBeVisible()
    await expect(options.getByRole('checkbox', { name: 'Encrypt' })).toBeInViewport({ ratio: 1 })
    await compose.getByRole('button', { name: 'Close' }).click()
  })

  await test.step('WM-SMI-029: the banner and its details', async () => {
    await openMessage(page, 'Fixture valid')
    await expect(banner(page)).toContainText('Signed by carol <carol@example.net>')
    await banner(page).getByRole('button', { name: 'Details' }).click()
    await expect(banner(page).locator('.smime-details')).toContainText('SHA-256')
    await fitsPhone(page, info, 'smime-banner', [banner(page).getByRole('button', { name: 'Hide' })])
  })
})

test('WM-SMI-037: the S/MIME settings fit a phone, in English and in French', async ({ page, browserName }, info) => {
  test.fail(true, 'BUG w8-masked-04: the Remove button of a certificate row is narrower than its text on a phone')
  const name = info.project.name === 'iphone' ? 's35' : 's36'
  await signIn(page, browserName, userOf(name), '#/settings/smime')
  await importOwn(page, name)
  await trustRoot(page)
  const problems: string[] = []
  for (const lang of ['en-US', 'fr-CA']) {
    await page.goto(`/webmail/?lang=${lang}#/settings/smime`)
    await expect(page.locator('.smime-settings .cert-row').first()).toBeVisible()
    try {
      await expectFitsWidth(page, '.smime-settings')
    } catch (err) {
      problems.push(`${lang}: ${(err as Error).message.split('\n').slice(0, 8).join(' ')}`)
      await page.screenshot({
        path: path.join(EVIDENCE, `w8-masked-04-${info.project.name}-${lang}.png`),
        fullPage: true,
      })
    }
  }
  expect(problems).toEqual([])
})
