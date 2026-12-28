import type { Page } from '@playwright/test'
import { openIn } from '../../webmail/suite/localized.ts'
import {
  accountOf,
  expect,
  type Json,
  jmap,
  newUser,
  PushService,
  signIn,
  stubPushManager,
  subscriptions,
  test,
  turnOn,
  workerOf,
} from './support.ts'

test.describe.configure({ mode: 'serial' })

let service: PushService
test.beforeAll(async () => {
  service = await PushService.start()
})
test.afterAll(async () => {
  await service.close()
})

test.use({ permissions: ['notifications'], timezoneId: 'UTC', expectedErrors: [/status of 404/] })

const ON = 'Notifications are on'
const OFF = 'Notifications are off'
const status = (page: Page) => page.locator('[aria-live=polite]').first()
const turnOnButton = (page: Page) => page.getByRole('button', { name: 'Turn on notifications' })
const turnOffButton = (page: Page) => page.getByRole('button', { name: 'Turn off notifications' })

/** A signed-in page with notifications on (server subscription made and verified). */
async function enabled(page: Page, name: string) {
  const user = await newUser('off')
  const keys = service.subscription(name)
  await stubPushManager(page, keys)
  await signIn(page, user, '#/settings/notifications')
  const worker = await workerOf(page)
  await turnOn(page, service, keys, worker)
  return { user, keys, worker }
}

test('D2: once on, the tab offers Turn off in place of Turn on', async ({ page }) => {
  await enabled(page, 'offers')
  await expect(turnOffButton(page)).toBeVisible()
  await expect(turnOnButton(page)).toHaveCount(0)
})

test('D2: Turn off destroys the server subscription and the browser one, and says so after a reload', async ({
  page,
}) => {
  const { user } = await enabled(page, 'off')
  expect(await subscriptions(user)).toHaveLength(1)
  await turnOffButton(page).click()
  await expect(status(page)).toHaveText(OFF)
  await expect(turnOnButton(page)).toBeEnabled()
  await expect(turnOffButton(page)).toHaveCount(0)
  expect(await subscriptions(user)).toEqual([])
  expect(await page.evaluate(() => localStorage.getItem('stub.push'))).toBeNull()
  expect(await page.evaluate(() => localStorage.getItem('webmail.push'))).toBeNull()

  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(status(page)).toHaveText(OFF)
  await page.waitForTimeout(500)
  expect(await subscriptions(user)).toEqual([])
})

test('D2: Turn on after Turn off subscribes again', async ({ page }) => {
  const { user, keys, worker } = await enabled(page, 'again')
  await turnOffButton(page).click()
  await expect(status(page)).toHaveText(OFF)
  await turnOnButton(page).click()
  // the helper `turnOn` answers the first verification, which is the destroyed subscription's
  const verifications = () => service.messages(keys).filter((m) => m['@type'] === 'PushVerification')
  await expect.poll(() => verifications().length).toBe(2)
  await worker.push(verifications()[1])
  await expect(status(page)).toHaveText(ON)
  await expect(turnOffButton(page)).toBeVisible()
  expect(await subscriptions(user)).toHaveLength(1)
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(status(page)).toHaveText(ON)
})

test('D2: when the server refuses, the error shows and notifications stay on', async ({ page }) => {
  const { user } = await enabled(page, 'refused')
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postData() ?? ''
    if (!body.includes('PushSubscription/set')) return route.fallback()
    const calls = JSON.parse(body).methodCalls as [string, unknown, string][]
    await route.fulfill({
      json: {
        methodResponses: calls.map(([, , id]) => [
          'error',
          { type: 'serverFail', description: 'The push store is down' },
          id,
        ]),
        sessionState: 's',
      },
    })
  })
  await turnOffButton(page).click()
  await expect(status(page)).toContainText('The push store is down')
  await expect(turnOffButton(page)).toBeEnabled()
  expect(await page.evaluate(() => localStorage.getItem('stub.push'))).not.toBeNull()
  await page.unroute('**/jmap/api')
  expect(await subscriptions(user)).toHaveLength(1)
})

test('D2: after Turn off a calendar alert shows in the page but not as a system notification', async ({ page }) => {
  const { user, worker } = await enabled(page, 'alert')
  await turnOffButton(page).click()
  await expect(status(page)).toHaveText(OFF)
  const account = await accountOf(user)
  const CALENDARS = 'urn:ietf:params:jmap:calendars'
  const [calendars] = await jmap(user, [['Calendar/get', { accountId: account, ids: null }, 'c']], [CALENDARS])
  const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)
  const [made] = await jmap(
    user,
    [
      [
        'CalendarEvent/set',
        {
          accountId: account,
          create: {
            e: {
              calendarIds: { [calendars?.list[0].id]: true },
              title: 'Planning review',
              start: `${day}T12:00:00`,
              timeZone: 'Etc/UTC',
              duration: 'PT1H',
              alerts: {
                a1: {
                  '@type': 'Alert',
                  trigger: {
                    '@type': 'AbsoluteTrigger',
                    when: new Date(Date.now() + 8_000).toISOString().replace(/\.\d+Z$/, 'Z'),
                  },
                },
              },
            },
          },
        },
        'e',
      ],
    ],
    [CALENDARS],
  )
  const event = made?.created?.e as Json
  expect(event, JSON.stringify(made)).toBeTruthy()
  await page.goto('/webmail/#/')
  const list = page.getByRole('alert', { name: 'Calendar alerts' })
  await expect(list.getByText('Planning review')).toBeVisible({ timeout: 30_000 })
  await page.waitForTimeout(1000)
  expect((await worker.shown()).filter((n) => n.tag === `alert-${event.id}-a1`)).toEqual([])
})

test('D2: the button and the status read French', async ({ page }) => {
  await enabled(page, 'fr')
  await openIn(page, 'fr-CA', '#/settings/notifications')
  const off = page.getByRole('button', { name: 'Désactiver les notifications' })
  await expect(off).toBeVisible()
  await off.click()
  await expect(status(page)).toHaveText('Les notifications sont désactivées')
  await expect(page.getByRole('button', { name: 'Activer les notifications' })).toBeVisible()
})
