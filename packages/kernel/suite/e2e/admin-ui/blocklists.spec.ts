import { expect, type Page, type Route, test } from '@playwright/test'
import type { BlocklistRow, BlocklistStatus } from '../../src/admin-ui/onboard.ts'
import { OPERATOR, signIn, TENANT_ADMIN, watchErrors } from './support.ts'

// The suite's server declares documentation addresses only, which are never checked: the blocklist API is answered
// here, the rest of the page by the real server (the to-do counts with this blocklist count added).

const row = (r: Partial<BlocklistRow> & Pick<BlocklistRow, 'address' | 'list' | 'status'>): BlocklistRow => ({
  answers: [],
  meanings: [],
  unchecked: null,
  checkedAt: '2026-12-16T09:00:00.000Z',
  listedSince: null,
  mutedUntil: null,
  delist: null,
  ...r,
})

const ZEN = 'https://check.spamhaus.org/'
const listed = (): BlocklistStatus => ({
  enabled: true,
  dqs: false,
  addresses: ['8.8.8.8', '2a00:1450::1', '9.9.9.9'],
  skipped: [{ value: '10.0.0.1', reason: 'not public' }],
  more: 0,
  lists: [
    { zone: 'zen.spamhaus.org', ipv4: true, ipv6: true, delist: ZEN },
    { zone: 'bl.spamcop.net', ipv4: true, ipv6: false, delist: 'https://www.spamcop.net/bl.shtml' },
  ],
  results: [
    row({
      address: '8.8.8.8',
      list: 'zen.spamhaus.org',
      status: 'listed',
      answers: ['127.0.0.2'],
      meanings: ['SBL: a spam source or spam operation'],
      listedSince: '2026-12-16T09:00:00.000Z',
      delist: ZEN,
    }),
    row({ address: '8.8.8.8', list: 'bl.spamcop.net', status: 'clean', delist: 'https://www.spamcop.net/bl.shtml' }),
    row({ address: '2a00:1450::1', list: 'zen.spamhaus.org', status: 'clean', delist: ZEN }),
    row({
      address: '9.9.9.9',
      list: 'zen.spamhaus.org',
      status: 'unknown',
      unchecked: 'the list refused the query: it came through a public or open resolver',
      delist: ZEN,
    }),
    row({ address: '9.9.9.9', list: 'bl.spamcop.net', status: 'clean' }),
  ],
  checkedAt: '2026-12-16T09:00:00.000Z',
})

/** Serves the blocklist API from `state`; PUT mutes, DELETE unmutes, POST is refused as too soon. */
async function serve(page: Page, initial: BlocklistStatus) {
  let state = initial
  const calls: string[] = []
  const json = (route: Route, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  const alerting = () => state.results.filter((r) => r.status === 'listed' && r.mutedUntil === null).length
  await page.route('**/api/v1/onboard/blocklists**', async (route) => {
    const req = route.request()
    calls.push(`${req.method()} ${new URL(req.url()).pathname}`)
    if (req.method() === 'GET') return json(route, state)
    if (req.method() === 'POST')
      return route.fulfill({
        status: 429,
        contentType: 'application/problem+json',
        headers: { 'retry-after': '42' },
        body: JSON.stringify({
          type: 'rate-limited',
          title: 'rate-limited',
          detail: 'checked moments ago: try again in 42 s',
        }),
      })
    if (req.method() === 'PUT') {
      const { address, list, days } = req.postDataJSON() as { address: string; list: string; days: number }
      const until = new Date(Date.parse('2026-12-16T09:00:00.000Z') + days * 86_400_000).toISOString()
      state = {
        ...state,
        results: state.results.map((r) => (r.address === address && r.list === list ? { ...r, mutedUntil: until } : r)),
      }
      return json(route, state)
    }
    state = { ...state, results: state.results.map((r) => ({ ...r, mutedUntil: null })) }
    return route.fulfill({ status: 204 })
  })
  await page.route('**/api/v1/todo', async (route) => {
    const res = await route.fetch()
    const counts = (await res.json()) as { total: number }
    return json(route, { ...counts, blocklists: alerting(), total: counts.total + alerting() })
  })
  return calls
}

const banner = (page: Page) => page.getByRole('complementary', { name: 'Blocklist status' })
const shot = async (page: Page, name: string) => {
  if (process.env.BLOCKLIST_SHOTS)
    await page.screenshot({ path: `${process.env.BLOCKLIST_SHOTS}/${name}.png`, fullPage: true })
}

test('a listed sending address: a red banner on every page, the count on Domains, the listing on its card', async ({
  page,
}) => {
  const errors = watchErrors(page)
  await serve(page, listed())
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await expect(banner(page)).toHaveClass(/dns-banner-error/)
  await expect(banner(page)).toContainText('8.8.8.8 on zen.spamhaus.org')
  await expect(banner(page)).toContainText('127.0.0.2 (SBL: a spam source or spam operation)')
  await expect(banner(page).getByRole('link', { name: 'Ask for removal' })).toHaveAttribute('href', ZEN)
  await expect(page.getByRole('img', { name: /1 listing of a sending address on a DNS blocklist/ })).toBeVisible()
  await banner(page).getByRole('link', { name: 'See the blocklists' }).click()
  const card = page.getByRole('region', { name: 'Blocklists' })
  const table = card.getByRole('table', { name: 'Blocklist listings' })
  await expect(table.locator('tr[data-address="8.8.8.8"][data-list="zen.spamhaus.org"]')).toContainText('Listed')
  await expect(table.locator('tr[data-address="9.9.9.9"][data-list="zen.spamhaus.org"]')).toContainText(
    'Could not check',
  )
  await expect(card.locator('li[data-address="2a00:1450::1"]')).toContainText('not listed on 1 list')
  await expect(card).toContainText('10.0.0.1 (not a public address)')
  await expect(card.locator('[data-note=spamhaus]')).toContainText('dqs_key')
  await shot(page, 'blocklists-listed')
  expect(errors).toEqual([])
})

test('mute a listing for a week: the banner and the count go, the row shows until when; unmute brings them back', async ({
  page,
}) => {
  const calls = await serve(page, listed())
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/domains')
  const card = page.getByRole('region', { name: 'Blocklists' })
  await card.getByRole('combobox', { name: 'Mute 8.8.8.8 on zen.spamhaus.org for' }).selectOption('7')
  const zen = card.locator('tr[data-address="8.8.8.8"][data-list="zen.spamhaus.org"]')
  await expect(zen).toContainText('Muted until 2026-12-23 09:00 UTC')
  await expect(banner(page)).toHaveCount(0)
  await expect(page.getByRole('img', { name: /DNS blocklist/ })).toHaveCount(0)
  expect(calls).toContain('PUT /api/v1/onboard/blocklists/mutes')
  await shot(page, 'blocklists-muted')
  await zen.getByRole('button', { name: 'Unmute' }).click()
  await expect(banner(page)).toBeVisible()
  expect(calls).toContain('DELETE /api/v1/onboard/blocklists/mutes/8.8.8.8/zen.spamhaus.org')
})

test('check now, too soon after the last: the refusal says when to try again', async ({ page }) => {
  await serve(page, listed())
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/domains')
  const card = page.getByRole('region', { name: 'Blocklists' })
  await card.getByRole('button', { name: 'Check now' }).click()
  await expect(card).toContainText('try again in 42 s')
})

test('no public sending address configured: nothing is checked, and the card says what to set', async ({ page }) => {
  await serve(page, { ...listed(), addresses: [], results: [], checkedAt: null })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/domains')
  const card = page.getByRole('region', { name: 'Blocklists' })
  await expect(card.locator('[data-blocklists=none]')).toContainText('haraka quickstart --ip')
  await expect(card.getByRole('button', { name: 'Check now' })).toBeDisabled()
  await expect(banner(page)).toHaveCount(0)
  await shot(page, 'blocklists-none')
})

test("a tenant admin sees neither the card nor the banner: the server's addresses are the operator's", async ({
  page,
}) => {
  const calls = await serve(page, listed())
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Blocklists' })).toHaveCount(0)
  await expect(banner(page)).toHaveCount(0)
  expect(calls).toEqual([])
})
