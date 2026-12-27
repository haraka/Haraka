import { expect, test } from './kit.ts'
import { listRows } from './kit.ts'
import { ALICE, useSuite } from './suite.ts'

const suite = useSuite({
  files: { 'webmail.ini': '[main]\nauth=basic\n' },
  prepare: async (s) => void (await s.mail([{ subject: 'Hello', at: '2026-11-01T10:00:00Z' }])),
})

test('WM-LGN-011: basic-auth mode signs in with HTTP Basic, keeps the credentials in memory and asks again after a reload', async ({
  page,
  context,
  problems,
}) => {
  // the wrong password is a 401 of the JMAP session; /api/v1/me is the account-link probe, which carries no credentials
  problems.allow.push(/http 401: GET \S+\/(\.well-known\/jmap|api\/v1\/me)/, /console: Failed to load resource.* 401/)
  const jmap: Record<string, string | undefined>[] = []
  page.on('request', (r) => {
    if (r.url().includes('/jmap/api') && r.method() === 'POST') jmap.push(r.headers())
  })
  const config = (await (await page.request.get(`${suite.base}/webmail/config.json`)).json()) as { auth: string }
  expect(config.auth).toBe('basic')
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill('wrong')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toContainText('Wrong username or password')
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(listRows(page).first()).toBeVisible()
  expect(jmap.length).toBeGreaterThan(0)
  const basic = `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}`
  for (const h of jmap) {
    expect(h.authorization).toBe(basic)
    expect(h['x-csrf-token']).toBeUndefined()
  }
  expect(await context.cookies()).toEqual([])
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
  expect(stored).not.toContain(ALICE.password)
  expect(stored).not.toContain(Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64'))
  await page.reload()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await expect(page.locator('.app')).toHaveCount(0)
})
