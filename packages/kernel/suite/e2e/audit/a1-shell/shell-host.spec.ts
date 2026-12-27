import { expect, test, url } from './support.ts'

const port = () => new URL(url()).port

// the browser resolves these names to the loopback server, which sees them as the Host header
test.use({
  launchOptions: { args: ['--host-resolver-rules=MAP mail.admin.test 127.0.0.1, MAP stranger.example 127.0.0.1'] },
})

test('AD-SHELL-004: the title is "<host> admin" on a name the server owns, the configured one elsewhere', async ({
  page,
}) => {
  await page.goto(`http://mail.admin.test:${port()}/admin/`)
  await expect(page).toHaveTitle('mail.admin.test admin')
  await expect(page.locator('#app')).toContainText('mail.admin.test admin')
  await page.goto(`http://stranger.example:${port()}/admin/`)
  await expect(page).toHaveTitle('Haraka Admin')
  await expect(page.locator('#app')).toContainText('Haraka Admin')
  await page.goto('/admin/')
  await expect(page).toHaveTitle('Haraka Admin')
})

test('AD-SEC-004: config.json holds the four public fields and names the server after the Host', async ({ page }) => {
  const get = async (host: string) => {
    const r = await page.request.get(`${url()}/admin/config.json`, { headers: { host } })
    return { status: r.status(), cache: r.headers()['cache-control'], body: (await r.json()) as Record<string, string> }
  }
  const own = await get(`mail.admin.test:${port()}`)
  expect(own.status).toBe(200)
  expect(Object.keys(own.body).sort()).toEqual(['apiUrl', 'authUrl', 'title', 'webmailUrl'])
  expect(own.body.title).toBe('mail.admin.test admin')
  const other = await get(`stranger.example:${port()}`)
  expect(other.body.title).toBe('Haraka Admin')
  const loopback = await get(`127.0.0.1:${port()}`)
  expect(loopback.body.title).toBe('Haraka Admin')
  // the same title always answers with the same body (cached per title), and nothing secret is in it
  expect(await get(`mail.admin.test:${port()}`)).toEqual(own)
  expect(JSON.stringify(own.body)).not.toMatch(/secret|token|password|key/i)
})
