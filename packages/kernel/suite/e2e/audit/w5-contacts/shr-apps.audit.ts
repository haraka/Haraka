import type { Page } from '@playwright/test'
import { connectApp } from '../../../test/webmail/support/oauth-app.ts'
import { test } from './shr-support.ts'
import { expect, newUser, serverUrl, unique } from './support.ts'

const apps = (page: Page) => page.getByRole('heading', { name: 'Connected apps', level: 2 })

async function openApps(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Connected apps' }).click()
  await expect(apps(page)).toBeVisible()
}

const WORDS: Record<string, string> = {
  'mail:read': 'Read mail',
  'mail:write': 'Organise mail (move, flag, delete)',
  'mail:send': 'Send mail',
  'calendar:read': 'Read calendars',
  'calendar:write': 'Change calendars',
  'contacts:read': 'Read contacts',
  'contacts:write': 'Change contacts',
  'filters:write': 'Change filters',
  'files:read': 'Read files',
  'files:write': 'Change files',
  admin: 'Administer the server',
}

test('WM-SHR-033: Connected apps lists an app with its access in words, its limit and dates, and Disconnect asks first', async ({
  page,
  signIn,
}) => {
  const user = await newUser('shr033')
  const client = unique('Assistant ')
  await connectApp(serverUrl(), user, client, ['mail:read', 'mail:send', 'calendar:read'])
  await signIn(user)
  await openApps(page)
  const app = page.getByRole('listitem', { name: client })
  await expect(app.getByRole('heading', { name: client })).toBeVisible()
  await expect(app.getByRole('list', { name: 'Access' }).getByRole('listitem')).toHaveText([
    'Read mail',
    'Send mail',
    'Read calendars',
  ])
  await expect(app).toContainText('Limited to the last 90 days of mail.')
  await expect(app).toContainText(/Connected [A-Za-z]+ \d{1,2}, \d{4} · last used today/)

  await app.getByRole('button', { name: 'Disconnect' }).click()
  const ask = page.getByRole('dialog', { name: `Disconnect ${client}?` })
  await expect(ask).toContainText('It will lose access to your account at once.')
  await ask.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(ask).toHaveCount(0)
  await expect(app).toBeVisible()

  await app.getByRole('button', { name: 'Disconnect' }).click()
  await ask.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await expect(page.getByRole('status')).toContainText(`${client} disconnected`)
  await expect(app).toHaveCount(0)
  await expect(page.getByText('No apps are connected.')).toBeVisible()
  await page.getByRole('button', { name: '← Back to mail' }).click()
  await openApps(page)
  await expect(page.getByText('No apps are connected.')).toBeVisible()
})

test('WM-SHR-034: Connected apps says Loading…, says when the server has none, and shows a failure in an alert', async ({
  page,
  signIn,
  noise,
}) => {
  noise.allow(/404|500/)
  const user = await newUser('shr034')
  await signIn(user)
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/v1/me/oauth/grants', async (route) => {
    await held
    await route.fulfill({ status: 404, contentType: 'application/json', body: '{}' })
  })
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Connected apps' }).click()
  await expect(page.getByText('Loading…')).toBeVisible()
  release()
  await expect(page.getByText('This server does not offer connected apps.')).toBeVisible()
  await expect(page.getByText('Loading…')).toHaveCount(0)

  await page.unroute('**/api/v1/me/oauth/grants')
  await page.route('**/api/v1/me/oauth/grants', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }),
  )
  await page.getByRole('button', { name: '← Back to mail' }).click()
  await openApps(page)
  await expect(page.getByRole('alert')).toHaveText('The server answered 500')
  await expect(page.getByText('No apps are connected.')).toHaveCount(0)
})

test('WM-SHR-035: every scope reads in plain words, an unknown scope shows as it is, and the history limit is singular for one day', async ({
  page,
  signIn,
}) => {
  const user = await newUser('shr035')
  await signIn(user)
  const now = new Date().toISOString()
  const grant = (id: string, client: string, scopes: string[], historyDays?: number) => ({
    id,
    client,
    scopes,
    ...(historyDays === undefined ? {} : { historyDays }),
    createdAt: now,
    lastUsedAt: now,
  })
  const scopes = Object.keys(WORDS)
  await page.route('**/api/v1/me/oauth/grants', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        grants: [
          grant('g1', 'Every scope', [...scopes, 'weird:scope', 'mail:read'], 30),
          grant('g2', 'One day', ['mail:read'], 1),
          grant('g3', 'No limit', ['mail:read']),
        ],
      }),
    }),
  )
  await openApps(page)
  const every = page.getByRole('listitem', { name: 'Every scope' })
  await expect(every.getByRole('list', { name: 'Access' }).getByRole('listitem')).toHaveText([
    ...Object.values(WORDS),
    'weird:scope',
  ])
  await expect(every).toContainText('Limited to the last 30 days of mail.')
  await expect(page.getByRole('listitem', { name: 'One day' })).toContainText('Limited to the last 1 day of mail.')
  await expect(page.getByRole('listitem', { name: 'One day' })).not.toContainText('1 days')
  await expect(page.getByRole('listitem', { name: 'No limit' })).not.toContainText('Limited to')
})

test('WM-SHR-035: a real grant reads every scope in words (the admin scope is dropped for a plain user), with a 7-day limit; "all mail" has no limit line', async ({
  page,
  signIn,
}) => {
  const user = await newUser('shr035r')
  const limited = unique('Everything ')
  const unlimited = unique('Unlimited ')
  await connectApp(serverUrl(), user, limited, Object.keys(WORDS), '7')
  await connectApp(serverUrl(), user, unlimited, ['mail:read'], 'all')
  await signIn(user)
  await openApps(page)
  const app = page.getByRole('listitem', { name: limited })
  await expect(app.getByRole('list', { name: 'Access' }).getByRole('listitem')).toHaveText(
    Object.entries(WORDS)
      .filter(([scope]) => scope !== 'admin')
      .map(([, words]) => words),
  )
  await expect(app).toContainText('Limited to the last 7 days of mail.')
  const all = page.getByRole('listitem', { name: unlimited })
  await expect(all).toContainText('Read mail')
  await expect(all).not.toContainText('Limited to')
})
