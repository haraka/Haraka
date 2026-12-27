import { type APIRequestContext, expect as pwExpect } from '@playwright/test'
import { ALICE, Api, BOB, READ, openFiles, rowNamed, sandbox } from '../../webmail/files-support.ts'
import { test, expect } from './fixtures.ts'
import { basic, type Credentials, newUser, signInCookie } from './http.ts'
import { world } from './world.ts'

test.use({ serviceWorkers: 'block' })

const base = () => world().base

/** The download URL of a blob, from the JMAP session's template, as the webmail builds it. */
async function downloadUrl(accountId: string, blobId: string, name: string, type = 'application/octet-stream') {
  const { cookie } = await signInCookie(base(), ALICE)
  const session = (await (await fetch(`${base()}/.well-known/jmap`, { headers: { cookie } })).json()) as {
    downloadUrl: string
  }
  return session.downloadUrl
    .replace('{accountId}', accountId)
    .replace('{blobId}', blobId)
    .replace('{name}', encodeURIComponent(name))
    .replace('{type}', encodeURIComponent(type))
}

const download = async (url: string, headers: Record<string, string>) => fetch(url, { headers })

async function fileOf(alice: Api, parent: string, name: string, data: string | Uint8Array, type = 'text/plain') {
  const id = await alice.put(parent, name, data, type)
  const got = await alice.call<{ list: { id: string; blobId: string }[] }>('FileNode/get', {
    ids: [id],
    properties: ['blobId'],
  })
  return { id, blobId: got.list[0]?.blobId as string }
}

test('WM-PUBF-001: Copy link gives an in-app address that needs sign-in, and says so to someone without access', async ({
  page,
  browser,
  browserName,
  context,
  expected,
}) => {
  test.skip(browserName !== 'chromium', 'the clipboard is read in Chromium')
  expected.push(/response: 401 GET .*\/auth\/session/)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const alice = await Api.as(ALICE)
  const box = await sandbox(alice, 'copy link')
  await alice.put(box.id, 'secret.txt', 'private', 'text/plain')
  await openFiles(page, browserName, '#/files')
  await rowNamed(page, box.name).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy link' }).click()
  const link = await page.evaluate(() => navigator.clipboard.readText())
  expect(link).toBe(`${base()}/webmail/#/files/folder/${box.id}`)

  const stranger = await newUser(base(), 'nolink')
  const visitor = await browser.newContext({ serviceWorkers: 'block', baseURL: base() })
  const guest = await visitor.newPage()
  await guest.goto(link)
  await expect(guest.getByLabel('Email address')).toBeVisible()
  await expect(guest.getByText('secret.txt')).toHaveCount(0)
  await expect(guest.getByText(box.name)).toHaveCount(0)
  await guest.getByLabel('Email address').fill(stranger.username)
  await guest.getByLabel('Password').fill(stranger.password)
  await guest.getByRole('button', { name: 'Sign in' }).click()
  await expect(guest.getByText(/This folder is not available\./)).toBeVisible()
  await expect(guest.getByText('secret.txt')).toHaveCount(0)
  await visitor.close()
})

test('WM-PUBF-002: there is no public share route: /s/… and /share/… never give file bytes', async ({ request }) => {
  const alice = await Api.as(ALICE)
  const box = await sandbox(alice, 'no route')
  const file = await fileOf(alice, box.id, 'plain.txt', 'SECRET-BYTES')
  for (const path of [
    '/s/abc',
    `/s/${file.id}`,
    '/share/abc',
    `/share/${file.blobId}`,
    `/shares/${file.id}`,
    `/public/${file.id}`,
    `/files/${file.id}`,
  ]) {
    const res = await request.get(path, { maxRedirects: 0 })
    expect(
      [404, 405].includes(res.status()) ||
        (res.status() === 200 && /text\/html/.test(res.headers()['content-type'] ?? '')),
      `${path}: ${res.status()}`,
    ).toBe(true)
    expect(await res.text(), path).not.toContain('SECRET-BYTES')
    expect(res.headers()['content-disposition'], path).toBeUndefined()
    test.info().annotations.push({ type: 'status', description: `${path}: ${res.status()}` })
  }
})

test('WM-PUBF-003: a download needs a sign-in', async () => {
  const alice = await Api.as(ALICE)
  const box = await sandbox(alice, 'anonymous')
  const file = await fileOf(alice, box.id, 'x.txt', 'ANONYMOUS-BYTES')
  const url = await downloadUrl(alice.accountId, file.blobId, 'x.txt', 'text/plain')
  const asAlice = await signInCookie(base(), ALICE)
  const control = await download(url, { cookie: asAlice.cookie })
  expect(control.status).toBe(200)
  expect(await control.text()).toBe('ANONYMOUS-BYTES')
  const none = await download(url, {})
  expect(none.status).toBe(401)
  expect(await none.text()).not.toContain('ANONYMOUS-BYTES')
  const wrong = await download(url, { authorization: basic({ username: ALICE.username, password: 'wrong' }) })
  expect(wrong.status).toBe(401)
  const forged = await download(url, { cookie: '__Host-haraka_session=forged' })
  expect(forged.status).toBe(401)
})

test('WM-PUBF-004: a download is an attachment under a sandbox policy, and the app never asks for it as HTML', async () => {
  const alice = await Api.as(ALICE)
  const box = await sandbox(alice, 'headers')
  const html = '<script>alert(1)</script><h1>hello</h1>'
  const file = await fileOf(alice, box.id, 'page.html', html, 'text/html')
  const { cookie } = await signInCookie(base(), ALICE)
  // the link the app builds names no type
  for (const type of ['application/octet-stream', 'text/html']) {
    const res = await download(await downloadUrl(alice.accountId, file.blobId, 'page.html', type), { cookie })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition'), type).toMatch(/^attachment; filename="page\.html"/)
    expect(res.headers.get('content-security-policy'), type).toBe("default-src 'none'; sandbox")
    expect(res.headers.get('x-content-type-options'), type).toBe('nosniff')
    expect(await res.text()).toBe(html)
    if (type === 'application/octet-stream') expect(res.headers.get('content-type')).not.toMatch(/html/)
  }
})

test('WM-PUBF-005: a person a folder is shared with can download its file; a person it is not shared with cannot', async () => {
  const alice = await Api.as(ALICE)
  const bob = await Api.as(BOB)
  const carol = await newUser(base(), 'carol')
  const box = await sandbox(alice, 'shared download')
  const file = await fileOf(alice, box.id, 'plan.txt', 'THE-PLAN')
  const url = await downloadUrl(alice.accountId, file.blobId, 'plan.txt', 'text/plain')
  const asBob = await signInCookie(base(), BOB)
  const asCarol = await signInCookie(base(), carol)

  expect([403, 404]).toContain((await download(url, { cookie: asBob.cookie })).status)
  await alice.share(box.id, await alice.principalId('bob'), READ)
  const shared = await download(url, { cookie: asBob.cookie })
  expect(shared.status).toBe(200)
  expect(await shared.text()).toBe('THE-PLAN')
  const refused = await download(url, { cookie: asCarol.cookie })
  expect([403, 404]).toContain(refused.status)
  expect(await refused.text()).not.toContain('THE-PLAN')
  await alice.share(box.id, await alice.principalId('bob'), null)
  expect([403, 404], 'unsharing ends the access').toContain((await download(url, { cookie: asBob.cookie })).status)
  void bob
})

test('WM-PUBF-006: WebDAV files refuse the webmail cookie and accept an app password or a bearer token', async ({
  request,
}) => {
  const user = await newUser(base(), 'dav')
  const session = await signInCookie(base(), user)
  const alice = await Api.as(ALICE)
  void alice
  const propfind = (headers: Record<string, string>, r: APIRequestContext = request) =>
    r.fetch('/dav/files/', { method: 'PROPFIND', headers: { depth: '0', ...headers } })

  // a cookie is refused (403: no CSRF token for PROPFIND; the row expected 401, see the report)
  for (const method of ['PROPFIND', 'GET'])
    expect([401, 403], `${method} with the session cookie`).toContain(
      (await request.fetch('/dav/files/', { method, headers: { depth: '0', cookie: session.cookie } })).status(),
    )
  const anonymous = await propfind({})
  expect(anonymous.status()).toBe(401)
  expect(anonymous.headers()['www-authenticate']).toMatch(/Basic/)

  const made = await fetch(`${base()}/api/v1/me/app-passwords`, {
    method: 'POST',
    headers: {
      cookie: session.cookie,
      'x-csrf-token': session.csrf,
      'content-type': 'application/json',
      origin: base(),
    },
    body: JSON.stringify({ label: 'WebDAV audit' }),
  })
  expect(made.status).toBe(201)
  const { secret } = (await made.json()) as { secret: string }
  const withApp = await propfind({ authorization: basic({ username: user.username, password: secret } as Credentials) })
  expect([200, 207]).toContain(withApp.status())

  const withPassword = await propfind({ authorization: basic(user) })
  expect([200, 207]).toContain(withPassword.status())
  const token = await request.post('/auth/token', { data: user })
  const { access_token } = (await token.json()) as { access_token: string }
  const withBearer = await propfind({ authorization: `Bearer ${access_token}` })
  expect([200, 207]).toContain(withBearer.status())
  const wrong = await propfind({ authorization: basic({ username: user.username, password: 'not-it' }) })
  expect(wrong.status()).toBe(401)
})

void pwExpect
