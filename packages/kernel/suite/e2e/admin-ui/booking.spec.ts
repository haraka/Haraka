import { expect, test } from '@playwright/test'
import { OPERATOR, operatorApi, signIn, unique, watchErrors } from './support.ts'

test.beforeEach(async ({ page }) => signIn(page, OPERATOR.username, OPERATOR.password))

test("a domain's booking page setting: on by default, switched off and on again", async ({ page }) => {
  const errors = watchErrors(page)
  const domain = `${unique('booking')}.test`
  const { directory } = await operatorApi()
  await directory.putDomain({ name: domain, tenant: null, kind: 'local', separators: '+-' })
  await page.goto(`/admin/#/domains/${domain}`)
  const card = page.getByRole('region', { name: 'Booking pages' })
  const allowed = card.getByLabel('Accounts here may publish booking pages')
  await expect(allowed).toBeChecked()
  await allowed.uncheck()
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).bookingPages).toBe(false)
  await expect(allowed).not.toBeChecked()
  // the shared notice sits at the bottom of the window, over whatever is there
  await expect(page.getByRole('status')).toBeEmpty({ timeout: 10_000 })
  await card.screenshot({ path: '/tmp/v4-booking/admin-domain-booking.png' })
  await allowed.check()
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).bookingPages).toBeUndefined()
  // the other settings of the domain stay
  expect((await directory.domain(domain)).separators).toBe('+-')
  expect(errors).toEqual([])
})

test("a domain's video call setting: on by default, switched off and on again", async ({ page }) => {
  const errors = watchErrors(page)
  const domain = `${unique('video')}.test`
  const { directory } = await operatorApi()
  await directory.putDomain({ name: domain, tenant: null, kind: 'local', bookingPages: false })
  await page.goto(`/admin/#/domains/${domain}`)
  const card = page.getByRole('region', { name: 'Video calls' })
  const allowed = card.getByLabel('Video calls on new meetings')
  await expect(allowed).toBeChecked()
  await allowed.uncheck()
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).videoCalls).toBe(false)
  await expect(allowed).not.toBeChecked()
  await expect(page.getByRole('status')).toBeEmpty({ timeout: 10_000 })
  await card.screenshot({ path: '/tmp/w-event-video/admin-domain-video.png' })
  await allowed.check()
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).videoCalls).toBeUndefined()
  // the other settings of the domain stay
  expect((await directory.domain(domain)).bookingPages).toBe(false)
  expect(errors).toEqual([])
})
