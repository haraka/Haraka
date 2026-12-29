import { adminSignIn, expect, test } from './fixtures.ts'
import { OPERATOR } from '../../../test/idn/support/bed.ts'

test('scratch admin', async ({ page, bed }) => {
  await adminSignIn(page, OPERATOR)
  await page.goto('/admin/#/domains/new')
  for (const name of ['bücher.example', 'BÜCHER.example']) {
    await page.getByLabel('Domain name').fill(name)
    await page.getByRole('button', { name: 'Create domain' }).click()
    await page.waitForTimeout(500)
    console.log(name, '->', page.url(), '|', (await page.getByRole('alert').allTextContents()).join(';'))
  }
  await page.goto('/admin/#/domains')
  console.log(await page.getByRole('table', { name: 'Domains' }).innerText())
  await page.screenshot({ path: '/tmp/idn-admin.png' })
  await page.goto('/admin/#/domains/xn--bcher-kva.example')
  await page.waitForTimeout(800)
  console.log((await page.locator('main').innerText()).slice(0, 1500))
  await page.goto('/')
  await page.waitForTimeout(800)
  console.log(page.url())
})
