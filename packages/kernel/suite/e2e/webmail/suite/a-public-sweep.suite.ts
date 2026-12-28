import { expect, type Page, test } from '@playwright/test'
import { expectFits, sweepWidths } from '../../support/fit.ts'
import { suiteLogin } from '../phone.ts'
import { ALICE } from './global-setup.ts'
import { bookOrigin, reachMailDomain } from './mail-domain.ts'
import { authorizeUrl } from './public-pages.ts'
import { startUnsubscribeServer } from './unsubscribe-server.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London' })

// The file name sorts first, with the other sweeps.

/** The page the sweep made: later specs count Alice's booking pages. */
async function destroyBookingPage(page: Page, slug: string): Promise<void> {
  const headers = { authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}` }
  const session = (await (await page.request.get('/jmap/session', { headers })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['https://harakamail.com/jmap/booking']
  const using = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars', 'https://harakamail.com/jmap/booking']
  const call = async (name: string, args: Record<string, unknown>) =>
    (
      (await (
        await page.request.post('/jmap/api', {
          headers,
          data: { using, methodCalls: [[name, { accountId, ...args }, 'a']] },
        })
      ).json()) as { methodResponses: [string, { list?: { id: string; slug: string }[] }, string][] }
    ).methodResponses[0]?.[1]
  const id = (await call('BookingPage/get', {}))?.list?.find((p) => p.slug === slug)?.id
  if (id !== undefined) await call('BookingPage/set', { destroy: [id] })
}
test.beforeEach(({ context }) => reachMailDomain(context))

test('the pages for people outside fit at four widths in French', async ({ page, browser, request, browserName }) => {
  test.setTimeout(600_000)
  const slug = `sweep-${Date.now().toString(36)}`
  await suiteLogin(page, browserName, ALICE, '#/settings/booking')
  await page.getByRole('button', { name: 'New booking page' }).click()
  const form = page.getByRole('form', { name: 'New booking page' })
  await form.getByLabel('Title').fill('Intro call')
  await form.getByLabel('Address').fill(slug)
  await form.getByLabel('Shown as').fill('Alice Example')
  await form.getByLabel('Description').fill('Half an hour to get to know each other.')
  await form.getByRole('checkbox', { name: 'Email me about bookings' }).uncheck()
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('listitem', { name: 'Intro call', exact: true })).toBeVisible()

  const unsubscribe = await startUnsubscribeServer()
  const visitor = await (await browser.newContext({ baseURL: process.env.WEBMAIL_SUITE_URL })).newPage()
  try {
    const problems = [
      ...(await sweepWidths(page, ['booking times', 'booking form', 'oauth consent'], async (screen) => {
        if (screen === 'oauth consent') {
          await page.goto(await authorizeUrl(request, 'fr-CA'))
          await expect(page.locator('form button').first()).toBeVisible()
          return
        }
        await page.goto(`${bookOrigin()}/book/${slug}?lang=fr-CA`)
        await expect(page.locator('.book-times button').first()).toBeVisible()
        if (screen === 'booking form') await page.locator('.book-times button').first().click()
        await expect(page.locator(screen === 'booking form' ? '.book-form' : '.book-times')).toBeVisible()
      })),
      ...(await sweepWidths(visitor, ['oauth sign-in', 'unsubscribe', 'unsubscribed'], async (screen) => {
        if (screen === 'oauth sign-in') {
          await visitor.goto(await authorizeUrl(visitor.request, 'fr-CA'))
          await expect(visitor.locator('input[name=password]')).toBeVisible()
          return
        }
        await visitor.goto(`${unsubscribe.url(`sweep-${screen}@exemple.test`)}?lang=fr-CA`)
        if (screen === 'unsubscribed') await visitor.locator('button[type=submit]').click()
        await expect(visitor.locator('h1')).toBeVisible()
      })),
    ]
    expectFits(problems)
  } finally {
    await destroyBookingPage(page, slug)
    await visitor.context().close()
    await unsubscribe.stop()
  }
})
