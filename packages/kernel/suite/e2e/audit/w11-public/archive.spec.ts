import { assertWcagContrast } from '../../webmail/support.ts'
import { expectFits, sweepWidths } from '../../support/fit.ts'
import { bareTexts, expectNoEnglish, screenText } from '../../support/screen-text.ts'
import { expect, test } from './fixtures.ts'
import { evidence, newUser, operator, signInCookie, submit, unique, waitForMail } from './http.ts'
import { world } from './world.ts'

/** The browser logs the script of a hostile HTML post as blocked by the post's sandboxed frame (see the report). */
const BLOCKED_SCRIPT = /Blocked script execution in 'about:srcdoc'/
const w = () => world()
const team = () => w().lists.team.address
const archive = (address = team()) => `/lists/${address}/archive/`
const monthName = () => {
  const [y, m] = w().month.split('-').map(Number) as [number, number]
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}
const messageUrl = (id: string, address = team()) => `${archive(address)}msg/${id}@suite.test`

test('WM-PUB-036: the months page lists each month with its count and mbox, and the search box @phone', async ({
  page,
}) => {
  await page.goto(archive())
  await expect(page).toHaveTitle('Team archive')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Team')
  await expect(page.getByText('The team list.')).toBeVisible()
  await expect(page.getByRole('columnheader')).toHaveText(['Month', 'Posts', 'Download'])
  const row = page.getByRole('row', { name: new RegExp(monthName()) })
  await expect(row.getByRole('link', { name: monthName() })).toHaveAttribute('href', `${archive()}${w().month}`)
  await expect(row.getByRole('cell').nth(1)).toHaveText('9')
  await expect(row.getByRole('link', { name: 'mbox' })).toHaveAttribute('href', `${archive()}${w().month}.mbox`)
  await expect(page.getByText('Addresses are shortened to keep them from address harvesters.')).toBeVisible()
  const search = page.getByRole('search').getByRole('searchbox', { name: 'Search the archive' })
  await expect(search).toBeVisible()
  await expect(page.getByRole('search').getByRole('button', { name: 'Search' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  await page.goto(archive(w().lists.closed.address))
  await expect(page.getByText('No posts yet.')).toBeVisible()
  await expect(page.getByRole('table')).toHaveCount(0)
})

test('WM-PUB-037: a month shows its threads with the mbox link; a month without posts is a 404', async ({
  page,
  request,
}) => {
  await page.goto(`${archive()}${w().month}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(monthName())
  await expect(page.getByRole('link', { name: `Download ${w().month}.mbox` })).toHaveAttribute(
    'href',
    `${archive()}${w().month}.mbox`,
  )
  for (const subject of ['Shiny', 'Long', 'Attachments', 'Plans', '(no subject)'])
    await expect(page.getByRole('link', { name: subject, exact: true })).toBeVisible()
  // two replies to a post that is not in the archive hang from a placeholder
  await expect(
    page.locator('li', { hasText: '(earlier message not in the archive)' }).getByRole('link', { name: 'Re: Missing' }),
  ).toHaveCount(2)
  await expect(page.getByRole('link', { name: 'Shiny' })).toHaveAttribute('href', messageUrl('h1'))
  for (const month of ['2020-01', '2026-13', '2026-1', 'abc'])
    expect((await request.get(`${archive()}${month}`)).status(), month).toBe(404)
})

test('WM-PUB-038: a post shows subject, author, date, links and attachments @phone', async ({ page }) => {
  await page.goto(messageUrl('h3'))
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Attachments')
  const post = page.locator('article')
  await expect(post).toContainText('Alice')
  await expect(post).toContainText('Just a body.')
  await expect(post.getByRole('link', { name: 'permalink' })).toHaveAttribute('href', messageUrl('h3'))
  await expect(page.getByRole('link', { name: 'Whole thread' })).toHaveAttribute(
    'href',
    `${archive()}thread/h3@suite.test`,
  )
  await expect(page.getByRole('link', { name: monthName() })).toHaveAttribute('href', `${archive()}${w().month}`)
  await expect(post).toContainText('notes.txt (text/plain, 5 B)')
  await expect(post).toContainText('unnamed (application/octet-stream, 1.5 KB)')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  await page.goto(messageUrl('nosubject'))
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('(no subject)')
})

test('WM-PUB-039: a thread of more than 50 posts shows the first 50 and lists the rest', async ({ page }) => {
  await page.goto(`${archive(w().lists.big.address)}thread/b0@suite.test`)
  await expect(page.locator('article')).toHaveCount(50)
  await expect(page.getByText('The first 50 of 52 posts are shown; all of them:')).toBeVisible()
  await expect(
    page
      .locator('ul.threads a, ul.thread a, ul a[href*="/msg/b"]')
      .filter({ hasText: /Long thread/ })
      .first(),
  ).toBeVisible()
  const links = await page
    .locator('a[href*="/msg/b"]')
    .evaluateAll((as) => new Set(as.map((a) => a.getAttribute('href'))).size)
  expect(links, 'the list names all 52 posts').toBeGreaterThanOrEqual(52)
  // a thread of three posts shows all of them and no cut-off line
  await page.goto(`${archive()}thread/plans@suite.test`)
  await expect(page.locator('article')).toHaveCount(3)
  await expect(page.getByText(/posts are shown; all of them/)).toHaveCount(0)
})

test('WM-PUB-040: with scripts an HTML post shows sanitised in a sandboxed frame: no script, no remote image', async ({
  page,
  expected,
}) => {
  expected.push(BLOCKED_SCRIPT)
  const remote: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('tracker.example')) remote.push(r.url())
  })
  await page.goto(messageUrl('h1'))
  const frame = page.locator('div.post iframe.html')
  await expect(frame).toBeVisible()
  await expect(frame).toHaveAttribute('sandbox', 'allow-same-origin allow-popups allow-popups-to-escape-sandbox')
  await expect(frame).toHaveAttribute('title', 'Message')
  const body = page.frameLocator('div.post iframe.html')
  await expect(body.locator('b')).toHaveText('Rich')
  await expect(body.locator('a')).toHaveText('ev…@example.com')
  await expect(body.locator('a')).toHaveAttribute('href', 'mailto:ev…@example.com')
  expect(await body.locator('script').count()).toBe(0)
  await expect(body.locator('img')).not.toHaveAttribute('src', /.+/)
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined()
  expect(remote).toEqual([])
  await expect
    .poll(async () => (await frame.boundingBox())?.height ?? 0, { message: 'the frame fits its content' })
    .toBeLessThan(200)
})

test('WM-PUB-041: without scripts an HTML post shows its text version', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL })
  const page = await context.newPage()
  await page.goto(messageUrl('h1'))
  await expect(page.locator('article .text')).toHaveText('Plain version, write to ev…@example.com')
  await expect(page.locator('iframe')).toHaveCount(0)
  await context.close()
})

test('WM-PUB-039: a deep thread still fits the screen, and its month page too @phone', async ({ page }, info) => {
  test.fail(
    true,
    'BUG w11-public-01: the nested thread list indents each reply level without a limit and scrolls the page sideways',
  )
  const big = w().lists.big.address
  for (const path of [
    `${archive(big)}thread/b0@suite.test`,
    `${archive(big)}${w().month}`,
    `${archive(big)}msg/b51@suite.test`,
  ]) {
    await page.goto(path)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await evidence(page, `w11-public-01-${path.split('/').at(-1)}`)
    const fit = await page.evaluate(() => {
      const widest = Math.max(
        ...[...document.querySelectorAll('main *')].map((e) => Math.round(e.getBoundingClientRect().right)),
      )
      return { page: document.documentElement.scrollWidth, window: innerWidth, widest }
    })
    expect
      .soft(fit.page, `${info.project.name} ${path}: the page scrolls sideways (${JSON.stringify(fit)})`)
      .toBeLessThanOrEqual(fit.window)
    expect
      .soft(fit.widest, `${info.project.name} ${path}: content runs off the screen (${JSON.stringify(fit)})`)
      .toBeLessThanOrEqual(fit.window)
  }
})

test('WM-PUB-042: a query is shown as text, never as markup', async ({ page }) => {
  const query = '<img src=x onerror="window.hacked=1">'
  await page.goto(`${archive()}search?q=${encodeURIComponent(query)}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Search: ${query}`)
  expect(await page.locator('main img').count()).toBe(0)
  expect(await page.evaluate(() => (window as unknown as { hacked?: number }).hacked)).toBeUndefined()
  await expect(page.getByRole('searchbox', { name: 'Search the archive' })).toHaveValue(query)
})

test('WM-PUB-042: search finds a word, and says so for an empty or unmatched query', async ({ page }) => {
  await expect
    .poll(
      async () => {
        await page.goto(`${archive()}search?q=zebracrossing`)
        return page.getByRole('heading', { level: 1 }).textContent()
      },
      { message: 'the heading names the query' },
    )
    .toBe('Search: zebracrossing')
  await expect(page.getByRole('link', { name: 'Plans', exact: true })).toHaveAttribute('href', messageUrl('plans'))
  await expect(page.getByText('Nothing found.')).toHaveCount(0)
  await page.goto(`${archive()}search`)
  await expect(page.getByText('Type a word or phrase to look for.')).toBeVisible()
  await page.goto(`${archive()}search?q=nothing-matches-this`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Search: nothing-matches-this')
  await expect(page.getByText('Nothing found.')).toBeVisible()
  // the box on the page does the same
  await page.getByRole('searchbox', { name: 'Search the archive' }).fill('zebracrossing')
  await page.getByRole('button', { name: 'Search' }).click()
  await expect(page).toHaveURL(/search\?q=zebracrossing/)
})

test('WM-PUB-043: the month’s mbox is an attachment with quoted From lines, shortened addresses and intact ids', async ({
  request,
}) => {
  const res = await request.get(`${archive()}${w().month}.mbox`)
  expect(res.status()).toBe(200)
  expect(res.headers()['content-type']).toBe('application/mbox')
  expect(res.headers()['content-disposition']).toBe(`attachment; filename="team-${w().month}.mbox"`)
  const body = await res.text()
  expect(body.match(/^From MAILER-DAEMON /gm)?.length).toBe(9)
  expect(body).toContain('\n>From the whole team:')
  expect(body).not.toMatch(/^From the whole team/m)
  expect(body).not.toContain('carol.long@example.org')
  expect(body).toContain('ca...@example.org')
  expect(body).not.toContain('alice@suite.test')
  expect(body).toMatch(/^Message-ID: <plans@suite\.test>$/m)
  expect(body).toMatch(/^In-Reply-To: <plans@suite\.test>$/m)
  expect(body).toMatch(/^References: <plans@suite\.test> <plans-r1@suite\.test>$/m)

  // a members-only archive is not obscured: its readers are its members
  const { cookie } = await signInCookie(w().base, { username: 'alice@suite.test', password: 'alice-dev-password' })
  const members = await request.get(`${archive(w().lists.members.address)}${w().month}.mbox`, { headers: { cookie } })
  expect(members.status()).toBe(200)
  expect(await members.text()).toContain('alice@suite.test')
})

test('WM-PUB-046: pages are cached by ETag: 304 for the same state, a new tag for another language, a new post, or the script', async ({
  request,
}) => {
  const address = `${unique('cache')}@suite.test`
  const made = await operator(w().base, 'POST', '/api/v1/directory/principals', {
    kind: 'list',
    name: address,
    emails: [address],
    displayName: 'Cache list',
  })
  const { id } = (await made.json()) as { id: string }
  const put = await operator(w().base, 'PUT', `/api/v1/lists/${id}`, {
    post: 'anyone',
    archive: true,
    archiveAccess: 'public',
  })
  expect(put.ok).toBe(true)
  const post = (n: number) =>
    submit(w().submission, address, [
      'From: Alice <alice@suite.test>',
      `To: ${address}`,
      `Subject: Cache ${n}`,
      `Message-ID: <${unique('c')}@suite.test>`,
      '',
      'Body.',
    ])
  const posts = async (n: number) => {
    await expect
      .poll(async () => (await (await request.get(archive(address))).text()).match(/class="n">(\d+)</)?.[1])
      .toBe(String(n))
  }
  await post(1)
  await posts(1)

  const first = await request.get(archive(address))
  const etag = first.headers().etag as string
  expect(etag).toMatch(/^"[\w-]+"$/)
  expect(first.headers()['cache-control']).toBe('public, no-cache')
  const again = await request.get(archive(address), { headers: { 'if-none-match': etag } })
  expect(again.status()).toBe(304)
  expect(await again.text()).toBe('')
  expect(again.headers().etag).toBe(etag)
  const wrong = await request.get(archive(address), { headers: { 'if-none-match': '"other"' } })
  expect(wrong.status()).toBe(200)

  const french = await request.get(`${archive(address)}?lang=fr-CA`)
  expect(french.headers().etag).not.toBe(etag)
  expect((await request.get(`${archive(address)}?lang=fr-CA`, { headers: { 'if-none-match': etag } })).status()).toBe(
    200,
  )

  await post(2)
  await posts(2)
  const changed = await request.get(archive(address))
  expect(changed.headers().etag).not.toBe(etag)
  expect((await request.get(archive(address), { headers: { 'if-none-match': etag } })).status()).toBe(200)

  const script = await request.get(`${archive(address)}archive.js`)
  expect(script.status()).toBe(200)
  expect(script.headers()['content-type']).toBe('text/javascript; charset=utf-8')
  const scriptTag = script.headers().etag as string
  expect(scriptTag).not.toBe(changed.headers().etag)
  expect(
    (await request.get(`${archive(address)}archive.js`, { headers: { 'if-none-match': scriptTag } })).status(),
  ).toBe(304)
})

const SCREENS = {
  months: () => archive(),
  month: () => `${archive()}${w().month}`,
  message: () => messageUrl('h3'),
  'an HTML message': () => messageUrl('h1'),
  search: () => `${archive()}search?q=nothing-matches-this`,
  'empty search': () => `${archive()}search`,
  'list home': () => `/lists/${team()}/`,
  subscribe: () => `/lists/subscribe?l=${encodeURIComponent(team())}`,
  confirm: () => '/lists/confirm?t=0',
  unsubscribe: () => '/lists/unsubscribe?l=x&a=bob%40else.test&t=0',
} as const
const urlOf = (screen: keyof typeof SCREENS): string => {
  const s = SCREENS[screen]
  return typeof s === 'string' ? s : s()
}
const withLang = (url: string, lang: string) => `${url}${url.includes('?') ? '&' : '?'}lang=${lang}`

/** The list's, the posts' and the people's own words: they stay as they are in every language. */
const DATA = [
  /^Team$/,
  /^(?:The team list\.|Owners only\.)$/,
  /^(?:Alice|Shiny|Long|Attachments|Plans|Re: Plans|Re: Missing|Re: Long thread|Long thread|Just a body\.|Post \d+\.|noted)$/,
  /^mbox$/,
  /^\p{L}+ \d{4}$/u,
  /^[\w.…]+@[\w.-]+$/,
  /^[\w <…>.@]+ · \p{L}{3} \d/u,
  /^\S+, \p{L}{3} \d/u,
]

test.describe('WM-PUB-047: language and widths of the list and archive pages', () => {
  test('English pages say so in their headers', async ({ request }) => {
    const res = await request.get(archive())
    expect(res.headers()['content-language']).toBe('en')
    expect(res.headers().vary).toBe('Accept-Language')
    const home = await request.get(`/lists/${team()}/`)
    expect(home.headers()['content-language']).toBe('en')
    const byHeader = await request.get(archive(), { headers: { 'accept-language': 'fr-CA,fr;q=0.8' } })
    expect(byHeader.headers()['content-language']).toBe('fr-CA')
  })

  test('in French every screen follows ?lang= with no English left', async ({ page, expected }) => {
    expected.push(BLOCKED_SCRIPT)
    const english = [
      'Search',
      'Download',
      'Month',
      'Posts',
      'Addresses',
      'shortened',
      'permalink',
      'Whole',
      'unnamed',
      'Nothing',
      'Type',
      'Your address',
      'Post to',
      'Read the',
      'Subscription',
      'This link',
      'Dec',
      'PM',
      'KB',
    ]
    for (const screen of Object.keys(SCREENS) as (keyof typeof SCREENS)[]) {
      await page.goto(withLang(urlOf(screen), 'fr-CA'))
      await expect(page.locator('html'), screen).toHaveAttribute('lang', 'fr-CA')
      const texts = (await screenText(page)).filter((t) => !DATA.some((d) => d.test(t)) && !/^notes\.txt/.test(t))
      expectNoEnglish(texts, english)
    }
  })

  test('in the pseudo-language every text of the catalog is wrapped', async ({ page, expected }) => {
    expected.push(BLOCKED_SCRIPT)
    for (const screen of Object.keys(SCREENS) as (keyof typeof SCREENS)[]) {
      await page.goto(withLang(urlOf(screen), 'en-XA'))
      const texts = await screenText(page)
      expect(texts.length, screen).toBeGreaterThan(0)
      const bare = bareTexts(texts).filter(
        (t) => !DATA.some((d) => d.test(t)) && !/^\d{4}-\d{2}(?:\.mbox)?$/.test(t) && !/^notes\.txt/.test(t),
      )
      expect(bare, `${screen}: text that bypasses the catalog`).toEqual([])
    }
  })

  test('every screen has readable text contrast, light and dark', async ({ page, expected }) => {
    expected.push(BLOCKED_SCRIPT)
    for (const screen of Object.keys(SCREENS) as (keyof typeof SCREENS)[]) {
      await page.goto(urlOf(screen))
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await assertWcagContrast(page, `${screen} ${scheme}`)
      }
    }
  })

  test('every screen fits four widths @phone', async ({ page, expected }) => {
    expected.push(BLOCKED_SCRIPT)
    expectFits(
      await sweepWidths(page, Object.keys(SCREENS), async (screen) => {
        await page.goto(withLang(urlOf(screen as keyof typeof SCREENS), 'fr-CA'))
        await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
      }),
    )
  })
})

export { newUser, waitForMail }
