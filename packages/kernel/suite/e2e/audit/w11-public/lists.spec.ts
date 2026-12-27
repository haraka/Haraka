import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from './fixtures.ts'
import {
  type Credentials,
  evidence,
  local,
  mailbox,
  newUser,
  operator,
  signInCookie,
  submit,
  unique,
  waitForMail,
} from './http.ts'
import { world } from './world.ts'

const w = () => world()
const team = () => w().lists.team
/** The list whose posts and subscribers the tests change: the archive tests count the posts of the others. */
const news = () => w().lists.news
const subscribeForm = (list: string) => `/lists/subscribe?l=${encodeURIComponent(list)}`
const subscribers = async (listId: string): Promise<{ address: string; status: string }[]> =>
  (
    (await (await operator(w().base, 'GET', `/api/v1/lists/${listId}`)).json()) as {
      subscribers: { address: string; status: string }[]
    }
  ).subscribers

/** Posts the subscribe form of the list as a browser would (urlencoded, same origin). */
const requestSubscription = (
  request: APIRequestContext,
  list: string,
  email: string,
  headers: Record<string, string> = {},
) =>
  request.post(`/lists/subscribe?lang=en`, {
    headers: { origin: w().base, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    data: new URLSearchParams({ l: list, email }).toString(),
  })

const confirmLink = async (user: Credentials): Promise<string> => {
  const mail = await waitForMail(w().base, user, /^Confirm: subscribe/)
  const link = /https?:\/\/\S+\/lists\/confirm\?t=[0-9a-f]{32}/.exec(mail.text)?.[0]
  expect(link, `the confirm link in: ${mail.text}`).toBeTruthy()
  return local(link as string)
}

/** An active subscriber who has been sent a post, and the unsubscribe link in it. */
async function subscriberWithLink(): Promise<{ user: Credentials; link: string }> {
  const user = await newUser(w().base, 'sub')
  const put = await operator(
    w().base,
    'PUT',
    `/api/v1/lists/${news().id}/subscribers/${encodeURIComponent(user.username)}`,
    {
      status: 'active',
    },
  )
  expect(put.status).toBe(204)
  const subject = unique('Issue ')
  await submit(w().submission, news().address, [
    'From: Alice <alice@suite.test>',
    `To: ${news().address}`,
    `Subject: ${subject}`,
    `Message-ID: <${unique('p')}@suite.test>`,
    '',
    'Hello list.',
  ])
  const mail = await waitForMail(w().base, user, new RegExp(subject), ['List-Unsubscribe', 'List-Unsubscribe-Post'])
  const link = /<(https?:[^>]+)>/.exec(mail.headers['List-Unsubscribe'] as string)?.[1]
  expect(link, `List-Unsubscribe: ${mail.headers['List-Unsubscribe']}`).toBeTruthy()
  expect(mail.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
  return { user, link: local(link as string) }
}

test('WM-PUB-026: an open list’s homepage names the list, how to post, the archive and a subscribe form @phone', async ({
  page,
}) => {
  await page.goto(`/lists/${team().address}/`)
  await expect(page).toHaveTitle('Team')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Team')
  await expect(page.getByText('The team list.')).toBeVisible()
  await expect(page.locator('main p', { hasText: 'Post to' })).toHaveText(`Post to ${team().address}.`)
  await expect(page.locator('main p strong')).toHaveText(team().address)
  await expect(page.getByRole('link', { name: 'Read the archive' })).toHaveAttribute(
    'href',
    `/lists/${team().address}/archive/`,
  )
  await expect(page.getByRole('heading', { level: 2, name: 'Subscribe' })).toBeVisible()
  await expect(page.getByLabel('Your address')).toHaveAttribute('type', 'email')
  await expect(page.getByLabel('Your address')).toHaveAttribute('required', '')
  await expect(page.getByRole('button', { name: 'Subscribe' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  // a closed list: no form, and no link to an archive with no posts
  await page.goto(`/lists/${w().lists.closed.address}/`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Closed list')
  await expect(page.getByText("Subscription is closed: the list's owners add members.")).toBeVisible()
  await expect(page.getByRole('button', { name: 'Subscribe' })).toHaveCount(0)
  await expect(page.getByLabel('Your address')).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Read the archive' })).toHaveCount(0)
})

test('WM-PUB-026: the homepage form subscribes: the page answers and the confirmation mail arrives', async ({
  page,
}) => {
  const user = await newUser(w().base, 'home')
  await page.goto(`/lists/${team().address}/`)
  await page.getByLabel('Your address').fill(user.username)
  await page.getByRole('button', { name: 'Subscribe' }).click()
  await expect(page.getByText(`If ${user.username} can subscribe, a confirmation request is on its way.`)).toBeVisible()
  await confirmLink(user)
})

test('WM-PUB-027: a list address without its slash redirects; lists that are not public are one 404', async ({
  request,
}) => {
  const moved = await request.get(`/lists/${team().address}`, { maxRedirects: 0 })
  expect(moved.status()).toBe(301)
  expect(moved.headers().location).toBe(`/lists/${team().address}/`)
  const answers: string[] = []
  for (const address of [w().lists.hidden.address, w().lists.members.address, 'nobody@suite.test']) {
    const res = await request.get(`/lists/${address}/`)
    expect(res.status(), address).toBe(404)
    const body = await res.text()
    expect(body).toContain('<h1>Not found</h1>')
    answers.push(body)
  }
  expect(new Set(answers).size, 'the three answers are the same page').toBe(1)
})

test('WM-PUB-028: the subscribe form asks for an address @phone', async ({ page }) => {
  await page.goto(subscribeForm(team().address))
  await expect(page).toHaveTitle(`Subscribe to ${team().address}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Subscribe to ${team().address}`)
  const field = page.getByLabel('Address')
  await expect(field).toHaveAttribute('type', 'email')
  await expect(field).toHaveAttribute('required', '')
  await expect(page.getByRole('button', { name: 'Subscribe' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('WM-PUB-029: a text that is not an address is a 400 with the form again', async ({ request }) => {
  const res = await requestSubscription(request, team().address, 'not-an-address')
  expect(res.status()).toBe(400)
  const html = await res.text()
  expect(html).toContain('That is not an address.')
  expect(html).toContain('<button type="submit">Subscribe</button>')
  expect(html).toContain('type="email"')
})

test('WM-PUB-030: asking again and again for one address is refused with 429 and Retry-After', async ({ request }) => {
  const user = await newUser(w().base, 'limit')
  for (let i = 0; i < 3; i++)
    expect((await requestSubscription(request, team().address, user.username)).status()).toBe(200)
  const res = await requestSubscription(request, team().address, user.username)
  expect(res.status()).toBe(429)
  expect(await res.text()).toContain('Too many requests. Try again later.')
  expect(Number(res.headers()['retry-after'])).toBeGreaterThan(0)
  // other addresses are not held back by it
  const other = await newUser(w().base, 'limit')
  expect((await requestSubscription(request, team().address, other.username)).status()).toBe(200)
})

test('WM-PUB-031: a valid address is told a request is on its way, the same for a list that does not exist', async ({
  request,
}) => {
  const user = await newUser(w().base, 'ask')
  const real = await requestSubscription(request, team().address, user.username)
  expect(real.status()).toBe(200)
  const sentence = `If ${user.username} can subscribe, a confirmation request is on its way.`
  expect(await real.text()).toContain(sentence)
  const ghost = await requestSubscription(request, 'nobody@suite.test', user.username)
  expect(ghost.status()).toBe(200)
  expect(await ghost.text()).toContain(sentence)

  const mail = await waitForMail(w().base, user, /^Confirm: subscribe/)
  expect(mail.subject).toBe(`Confirm: subscribe ${team().address}`)
  expect(mail.text).toContain(`asked to subscribe ${user.username} to`)
  await confirmLink(user)
  // the closed list and the unknown list send nothing
  const closed = await newUser(w().base, 'closed')
  await requestSubscription(request, w().lists.closed.address, closed.username)
  await requestSubscription(request, 'nobody@suite.test', closed.username)
  await requestSubscription(request, team().address, closed.username)
  await confirmLink(closed)
  const mails = (await mailbox(w().base, closed)).filter((m) => /^Confirm:/.test(m.subject))
  expect(mails.map((m) => m.subject)).toEqual([`Confirm: subscribe ${team().address}`])
})

test('WM-PUB-032: the confirm page asks first; the button subscribes; a bad or used link is a 400', async ({
  page,
  request,
}) => {
  const user = await newUser(w().base, 'conf')
  await requestSubscription(request, team().address, user.username)
  const link = await confirmLink(user)
  await page.goto(link)
  await expect(page).toHaveTitle('Confirm')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Confirm')
  await expect(page.locator('main, body').first().getByRole('paragraph')).toHaveCount(0)
  expect((await subscribers(team().id)).filter((s) => s.address === user.username)).toEqual([])
  await page.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Confirmed')
  await expect(page.getByText(`${user.username}: subscribe confirmed.`)).toBeVisible()
  expect((await subscribers(team().id)).filter((s) => s.address === user.username)).toMatchObject([
    { status: 'active' },
  ])

  // the same link again, a made-up token and a malformed one
  for (const url of [link, '/lists/confirm?t=00000000000000000000000000000000', '/lists/confirm?t=0']) {
    const res = await request.post(url, { headers: { origin: w().base } })
    expect(res.status(), url).toBe(400)
    expect(await res.text()).toContain('This link is not valid or has expired.')
  }
  const bad = await page.goto('/lists/confirm?t=0')
  expect(bad?.status()).toBe(200)
  await page.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('This link is not valid or has expired.')).toBeVisible()
})

test('WM-PUB-032: asking to leave by mail is confirmed on the same page ("unsubscribe confirmed")', async ({
  page,
}) => {
  const alice = { username: 'alice@suite.test', password: 'alice-dev-password' }
  const put = await operator(
    w().base,
    'PUT',
    `/api/v1/lists/${news().id}/subscribers/${encodeURIComponent(alice.username)}`,
    {
      status: 'active',
    },
  )
  expect(put.status).toBe(204)
  const earlier = new Set((await mailbox(w().base, alice)).map((m) => m.text))
  const [name] = news().address.split('@')
  await submit(
    w().submission,
    `${name}+unsubscribe@suite.test`,
    [
      'From: <alice@suite.test>',
      `To: ${name}+unsubscribe@suite.test`,
      `Message-ID: <${unique('u')}@suite.test>`,
      '',
      'unsubscribe',
    ],
    'alice@suite.test',
  )
  const mail = await waitForMail(w().base, alice, /^Confirm: unsubscribe/, [], earlier)
  const link = /https?:\/\/\S+\/lists\/confirm\?t=[0-9a-f]{32}/.exec(mail.text)?.[0] as string
  await page.goto(local(link))
  await page.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Confirmed')
  await expect(page.getByText('alice@suite.test: unsubscribe confirmed.')).toBeVisible()
})

test('WM-PUB-033: the unsubscribe link asks, the button unsubscribes, a changed link is a 400', async ({ page }) => {
  const { user, link } = await subscriberWithLink()
  await page.goto(link)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Unsubscribe')
  await expect(page.getByText(`Unsubscribe ${user.username}?`)).toBeVisible()
  expect((await subscribers(news().id)).find((s) => s.address === user.username)?.status).toBe('active')
  await page.getByRole('button', { name: 'Unsubscribe' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Unsubscribed')
  await expect(page.getByText(`${user.username} gets no more mail from this list.`)).toBeVisible()
  expect((await subscribers(news().id)).find((s) => s.address === user.username)?.status).toBe('unsubscribed')

  const other = await subscriberWithLink()
  const altered = other.link.replace(
    /t=([0-9a-f]+)/,
    (_, mac: string) => `t=${mac.slice(0, -1)}${mac.endsWith('0') ? '1' : '0'}`,
  )
  expect(altered).not.toBe(other.link)
  await page.goto(altered)
  await page.getByRole('button', { name: 'Unsubscribe' }).click()
  await expect(page.getByText('This link is not valid.')).toBeVisible()
  expect((await subscribers(news().id)).find((s) => s.address === other.user.username)?.status).toBe('active')
})

test('WM-PUB-033: a mail provider’s one-click POST works from any origin and without a browser', async ({
  request,
}) => {
  const { user, link } = await subscriberWithLink()
  const res = await request.post(link, {
    headers: { origin: 'https://mail.provider.example', 'content-type': 'application/x-www-form-urlencoded' },
    data: 'List-Unsubscribe=One-Click',
  })
  expect(res.status()).toBe(200)
  expect(await res.text()).toContain(`${user.username} gets no more mail from this list.`)
  expect((await subscribers(news().id)).find((s) => s.address === user.username)?.status).toBe('unsubscribed')
})

test('WM-PUB-034: a subscribe or confirm form posted from another site is refused', async ({ request }) => {
  const user = await newUser(w().base, 'xsite')
  const foreign: Record<string, string>[] = [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }]
  for (const headers of foreign) {
    for (const url of ['/lists/subscribe', '/lists/confirm?t=00000000000000000000000000000000']) {
      const res = await request.post(url, {
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
        data: new URLSearchParams({ l: team().address, email: user.username }).toString(),
      })
      expect(res.status(), `${url} ${JSON.stringify(headers)}`).toBe(403)
      const html = await res.text()
      expect(html).toContain('<h1>Forbidden</h1>')
      expect(html).toContain('This form was sent from another site.')
    }
  }
  expect((await mailbox(w().base, user)).filter((m) => /^Confirm:/.test(m.subject))).toEqual([])
})

test('WM-PUB-035: other methods on the list pages get 405 with Allow', async ({ request }) => {
  for (const [method, path] of [
    ['PUT', '/lists/subscribe'],
    ['DELETE', '/lists/confirm'],
    ['PATCH', '/lists/unsubscribe'],
  ] as const) {
    const res = await request.fetch(path, { method })
    expect(res.status(), `${method} ${path}`).toBe(405)
    expect(res.headers().allow).toBe('GET, POST')
  }
})

test.describe('WM-PUB-044: a members-only archive', () => {
  const members = () => w().lists.members.address
  const path = () => `/lists/${members()}/archive/`
  const cookieOf = async (u: Credentials) => ({ cookie: (await signInCookie(w().base, u)).cookie })

  test('signed out: 403 with the way to sign in and come back', async ({ page }) => {
    const res = await page.goto(path())
    expect(res?.status()).toBe(403)
    await expect(page).toHaveTitle(/^Members only/)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Members only')
    await expect(
      page.getByText(`This archive is for members of ${members()}. Sign in, then open it again.`),
    ).toBeVisible()
    await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/webmail/')
    await expect(page.getByRole('link', { name: 'open it again' })).toHaveAttribute('href', path())
    expect(res?.headers()['cache-control']).toBe('no-store')
    expect(await page.content()).not.toContain('Members only post')
  })

  test('signed in, not a member: 403 says whose members', async ({ request }) => {
    const user = await newUser(w().base, 'outsider')
    const res = await request.get(path(), { headers: await cookieOf(user) })
    expect(res.status()).toBe(403)
    const html = await res.text()
    expect(html).toContain(`This archive is for members of ${members()}.`)
    expect(html).not.toContain('Sign in')
    expect(html).not.toContain('Members only post')
  })

  test('a member reads it, and caches keep it private', async ({ request, page, context, expected }) => {
    expected.push(/response: 401 GET .*\/auth\/session/)
    const alice = { username: 'alice@suite.test', password: 'alice-dev-password' }
    const res = await request.get(path(), { headers: await cookieOf(alice) })
    expect(res.status()).toBe(200)
    expect(res.headers()['cache-control']).toBe('private, no-cache')
    expect(res.headers().vary).toMatch(/cookie/i)
    expect(await res.text()).toContain(`archive/${w().month}`)
    const month = await request.get(`${path()}${w().month}`, { headers: await cookieOf(alice) })
    expect(await month.text()).toContain('Members only post')

    // in a browser: sign in to the webmail, then open the archive
    await page.goto('/webmail/')
    await page.getByLabel('Email address').fill(alice.username)
    await page.getByLabel('Password').fill(alice.password)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
    const opened = await page.goto(`${path()}${w().month}`)
    expect(opened?.status()).toBe(200)
    await expect(page.getByRole('link', { name: 'Members only post' })).toBeVisible()
    await context.clearCookies()
    expect((await page.goto(`${path()}${w().month}`))?.status()).toBe(403)
  })
})

test('WM-PUB-045: an archive that is off, or a list that does not exist, is the same 404', async ({ request }) => {
  const answers: string[] = []
  for (const address of [w().lists.hidden.address, 'nobody@suite.test']) {
    for (const path of ['archive/', `archive/${w().month}`, 'archive/msg/x%40suite.test', 'archive/search?q=a']) {
      const res = await request.get(`/lists/${address}/${path}`)
      expect(res.status(), `${address} ${path}`).toBe(404)
      const body = await res.text()
      expect(body).toContain('<h1>Not found</h1>')
      expect(body).toContain('There is no archive here.')
      if (path === 'archive/') answers.push(body)
    }
  }
  expect(new Set(answers).size).toBe(1)
})

export type { Page }

test('WM-PUB-045: an error page of the archive is titled by its heading', async ({ page }) => {
  test.fail(true, 'BUG w11-public-02: the title of an archive error page has " archive" appended: "Not found archive"')
  await page.goto(`/lists/${w().lists.hidden.address}/archive/`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Not found')
  await evidence(page, 'w11-public-02')
  expect(await page.title()).toBe('Not found')
  await page.goto(`/lists/${w().lists.members.address}/archive/`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Members only')
  expect(await page.title()).toBe('Members only')
})
