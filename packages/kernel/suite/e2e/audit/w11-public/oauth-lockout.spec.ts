import { base32Decode, hotp, totpStep } from '#auth'
import { test, expect } from './fixtures.ts'
import { startAuditSuite } from './global-setup.ts'
import { type Credentials, newUser, signInCookie } from './http.ts'
import { authorize, signIn } from './oauth.ts'
import { OAUTH_CALLBACK } from './world.ts'

test.use({ serviceWorkers: 'block' })

/**
 * The suite's loopback address is never banned, so the lock-out needs a server of its own whose ban list is empty and
 * whose threshold is four failures.
 */
let suite: Awaited<ReturnType<typeof startAuditSuite>>
test.beforeAll(async () => {
  suite = await startAuditSuite({ 'ban.ini': '[main]\nallowlist=\nip_threshold=4\naccount_threshold=100\n' })
})
test.afterAll(async () => {
  await suite.stop()
})

async function enrol(base: string, user: Credentials): Promise<string> {
  const { cookie, csrf } = await signInCookie(base, user)
  const headers = { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json', origin: base }
  const setup = await fetch(`${base}/auth/totp/setup`, { method: 'POST', headers, body: '{}' })
  const { secret } = (await setup.json()) as { secret: string }
  const code = hotp(base32Decode(secret) as Uint8Array, totpStep(Date.now()) - 1)
  const confirm = await fetch(`${base}/auth/totp/confirm`, { method: 'POST', headers, body: JSON.stringify({ code }) })
  expect(confirm.status, await confirm.text()).toBeLessThan(300)
  return secret
}

test('WM-PUB-008: a two-step user is asked for the code, and many failures end in the lock-out text', async ({
  page,
  expected,
}) => {
  expected.push(/response: (401|429) POST .*\/auth\/login/)
  const user = await newUser(suite.base, 'totp')
  const secret = await enrol(suite.base, user)
  const reg = await fetch(`${suite.base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Assistant', redirect_uris: [OAUTH_CALLBACK] }),
  })
  const { client_id } = (await reg.json()) as { client_id: string }
  await page.goto(`${suite.base}${authorize({ client_id, resource: `${suite.base}/mcp` }).url}`)
  await expect(page.getByLabel('Code')).toBeHidden()

  await signIn(page, user)
  const alert = page.getByRole('alert')
  await expect(alert).toHaveText('Enter the code from your authenticator app.')
  await expect(page.getByLabel('Code')).toBeVisible()
  await expect(page.getByLabel('Code')).toBeFocused()

  // a right code (a step the enrolment did not use) goes on to the consent page
  const code = hotp(base32Decode(secret) as Uint8Array, totpStep(Date.now()) + 0)
  await page.getByLabel('Code').fill(code)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('form[action="/oauth/authorize"]')).toBeVisible()

  // another person, wrong codes until the server stops answering the question
  const other = await newUser(suite.base, 'totp')
  await enrol(suite.base, other)
  await page.context().clearCookies()
  await page.goto(`${suite.base}${authorize({ client_id, resource: `${suite.base}/mcp` }).url}`)
  await signIn(page, other)
  await expect(alert).toHaveText('Enter the code from your authenticator app.')
  for (let i = 0; i < 8; i++) {
    await page.getByLabel('Code').fill('000000')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(alert).toHaveText(/^(Wrong username or password\.|Too many attempts)/)
    if (/^Too many attempts/.test((await alert.textContent()) ?? '')) break
  }
  await expect(alert).toHaveText(
    'Too many attempts; try again later. Check your password. After many failed attempts, sign-in is paused for a few minutes.',
  )
})
