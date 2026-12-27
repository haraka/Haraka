import type { Page } from '@playwright/test'
import { sendMail } from '../../../test/admin-ui/support/smtp.ts'
import {
  clientsOf,
  evidence,
  expect,
  newUser,
  nav,
  OPERATOR,
  queueOne,
  signIn,
  TENANT,
  test,
  unique,
} from './support.ts'

const h1 = (page: Page, name: string) => page.getByRole('heading', { level: 1, name })
const attention = (page: Page) => page.getByRole('region', { name: 'Needs attention' })
const kpi = (page: Page) => page.getByRole('region', { name: 'Server summary' })
const zeros = {
  lists: 0,
  heldLists: [],
  dns: 0,
  certificates: 0,
  blocklists: 0,
  password: 0,
  video: 0,
  videoPages: [],
  total: 0,
}
const mockTodo = (page: Page, over: Record<string, unknown>) =>
  page.route('**/api/v1/todo', (route) => route.fulfill({ json: { ...zeros, ...over } }))

test('AD-DASH-001: Refresh reads health, metrics and the queue again, and nothing else', async ({ page }) => {
  const reads: Record<string, number> = {}
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1/', '')
    reads[path] = (reads[path] ?? 0) + 1
    return route.continue()
  })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await expect(h1(page, 'Dashboard')).toBeVisible()
  await expect(page.getByRole('list', { name: 'Storage jobs' })).toBeVisible()
  await page.waitForLoadState('networkidle')
  const before = { ...reads }
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect.poll(() => reads.readyz).toBe((before.readyz ?? 0) + 1)
  await expect.poll(() => reads.metrics).toBe((before.metrics ?? 0) + 1)
  await expect.poll(() => reads['queue/stats']).toBe((before['queue/stats'] ?? 0) + 1)
  await page.waitForLoadState('networkidle')
  expect(reads.todo).toBe(before.todo)
  expect(reads['store/maintenance']).toBe(before['store/maintenance'])
  expect(reads['onboard/dns-status']).toBe(before['onboard/dns-status'])
})

test('AD-DASH-003: the banner has a row for each count, each opening the place that deals with it', async ({
  page,
}) => {
  await mockTodo(page, { dns: 2, certificates: 3, blocklists: 1, password: 1, total: 7 })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const rows: [string, string][] = [
    ['2 domains with DNS problems', '#/domains'],
    ['3 failed certificate orders', '#/certificates'],
    ['1 listing of a sending address on a DNS blocklist', '#/domains'],
    ['Change the generated admin password', '#/me'],
  ]
  for (const [label, href] of rows) {
    const row = attention(page).getByRole('link', { name: label })
    await expect(row).toHaveAttribute('href', href)
  }
  await attention(page).getByRole('link', { name: 'Change the generated admin password' }).click()
  await expect(h1(page, 'My account')).toBeVisible()
})

test('AD-DASH-003: a domain whose DNS check fails puts a row on the banner (real check)', async ({ page }) => {
  const op = await clientsOf(OPERATOR)
  const domain = `${unique('dnsrow')}.test`
  await op.directory.putDomain({ name: domain, tenant: TENANT.id, kind: 'local' })
  try {
    await op.onboard.doctor(domain)
    await signIn(page, OPERATOR.username, OPERATOR.password)
    const row = attention(page).getByRole('link', { name: /domains? with DNS problems/ })
    await expect(row).toHaveAttribute('href', '#/domains')
    await expect(nav(page).locator('a[href="#/domains"] .nav-badge')).toHaveAttribute('aria-label', /DNS problems/)
  } finally {
    await op.directory.deleteDomain(domain)
  }
})

test('AD-DASH-004: failing storage cleanup is a row without a link and a failing job on the Storage card', async ({
  page,
}) => {
  const now = Date.now()
  await mockTodo(page, { storage: 1, total: 1 })
  await page.route('**/api/v1/store/maintenance', (route) =>
    route.fulfill({
      json: {
        gc: { lastRunAt: now - 60_000, lastOkAt: now - 3_600_000 * 5, lastError: 'disk full', intervalMs: 600_000 },
        sweep: { lastRunAt: now - 180_000, lastOkAt: now - 180_000, lastError: null, intervalMs: 600_000 },
      },
    }),
  )
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const row = attention(page).getByRole('listitem').filter({ hasText: 'Storage cleanup is failing' })
  await expect(row).toContainText('See Storage below.')
  await expect(row.getByRole('link')).toHaveCount(0)
  const jobs = page.getByRole('list', { name: 'Storage jobs' })
  const gc = jobs.getByRole('listitem').filter({ hasText: 'Blob cleanup' })
  await expect(gc).toContainText('Failed 1 min ago: disk full (last succeeded 5 h ago)')
  await expect(gc).toContainText('failing')
  const sweep = jobs.getByRole('listitem').filter({ hasText: 'Trash sweep' })
  await expect(sweep).toContainText('Ran 3 min ago')
  await expect(sweep).toContainText('ok')
  await expect(jobs.getByRole('listitem').filter({ hasText: 'Backup' })).toHaveCount(0)
})

test('AD-DASH-005: booking pages that ask for video with no provider are named on the banner', async ({ page }) => {
  await mockTodo(page, {
    video: 2,
    videoPages: [
      { slug: 'intro-call', owner: 'ada@admin.test' },
      { slug: 'demo', owner: 'bob@admin.test' },
    ],
    total: 2,
  })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const row = attention(page).getByRole('listitem').filter({ hasText: 'booking pages ask for video calls' })
  await expect(row).toContainText('2 booking pages ask for video calls but no video provider is loaded')
  await expect(row).toContainText('intro-call (ada@admin.test), demo (bob@admin.test)')
  await expect(row.getByRole('link')).toHaveCount(0)
  await mockTodo(page, { video: 1, videoPages: [{ slug: 'solo', owner: 'ada@admin.test' }], total: 1 })
  await page.goto('/admin/#/queue')
  await page.goto('/admin/#/dashboard')
  await expect(attention(page)).toContainText('1 booking page asks for video calls but no video provider is loaded')
})

test('AD-DASH-007: the summary strip: health, DNS in each state, traffic and queue', async ({ page }) => {
  let status: unknown[] | null = null
  await page.route('**/api/v1/onboard/dns-status', (route) =>
    status === null ? route.continue() : route.fulfill({ json: { domains: status } }),
  )
  const failing = {
    domain: 'bad.test',
    tenant: null,
    checkedAt: new Date().toISOString(),
    ok: false,
    checks: [{ id: 'mx', status: 'missing', required: true, found: [], message: 'No MX.' }],
  }
  const advice = {
    domain: 'ok.test',
    tenant: null,
    checkedAt: new Date().toISOString(),
    ok: true,
    checks: [{ id: 'dmarc', status: 'missing', required: false, found: [], message: 'No DMARC.' }],
  }
  const clean = { domain: 'clean.test', tenant: null, checkedAt: new Date().toISOString(), ok: true, checks: [] }
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const health = kpi(page).locator('.kpi').first()
  await expect(health).toContainText('Ready')
  await expect(health).toContainText(/^.*\d+\/\d+ checks passing/s)
  const dns = kpi(page).locator('[data-kpi=dns]')
  await expect(dns).toHaveAttribute('href', '#/domains')
  const states: [unknown[], string, string][] = [
    [[], '—', 'Not checked yet'],
    [[clean], 'All OK', '1 OK · 0 failing · 0 with advice'],
    [[clean, advice], 'Advice', '1 OK · 0 failing · 1 with advice'],
    [[clean, advice, failing], '1 to fix', '1 OK · 1 failing · 1 with advice'],
  ]
  for (const [domains, value, meta] of states) {
    status = domains
    await page.goto('/admin/#/queue')
    await page.goto('/admin/#/dashboard')
    await expect(dns.locator('.kpi-status')).toHaveText(value)
    await expect(dns.locator('.kpi-meta')).toHaveText(meta)
  }
  await expect(kpi(page)).toContainText(/\d+ SMTP sessions?/)
  await expect(kpi(page)).toContainText(/\d+ 5xx · \d+ 4xx/)
  await expect(kpi(page).locator('.kpi').nth(4)).toContainText(/Queue items\s*\d+\s*\d+(\.\d)? ?(B|KB|MB)/)
})

test('AD-DASH-008: the health card lists every check with its state', async ({ page }) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const card = page.getByRole('region', { name: 'Health', exact: true })
  await expect(card.getByText('Ready', { exact: true })).toBeVisible()
  const checks = card.getByRole('list', { name: 'Health checks' }).getByRole('listitem')
  await expect(checks.first()).toBeVisible()
  const count = await checks.count()
  expect(count).toBeGreaterThanOrEqual(8)
  for (const name of ['store', 'auth.directory', 'smtp', 'admin-ui']) {
    await expect(checks.filter({ hasText: name }).first()).toContainText('ok')
  }
  await expect(kpi(page)).toContainText(`${count}/${count} checks passing`)
})

test('AD-DASH-008: a server that is not ready shows which check fails', async ({ page }) => {
  test.fail(
    true,
    'BUG a1-shell-04: the 503 report is replaced by one "server: not ready" row; the failing check is never named',
  )
  await page.route('**/api/v1/readyz', (route) =>
    route.fulfill({
      status: 503,
      json: {
        live: true,
        ready: false,
        checks: [
          { name: 'store', ok: false, detail: 'disk full' },
          { name: 'smtp', ok: true },
        ],
      },
    }),
  )
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const card = page.getByRole('region', { name: 'Health', exact: true })
  await expect(card.getByText('Not ready', { exact: true })).toBeVisible()
  await evidence(page, 'a1-shell-04')
  const store = card.getByRole('listitem').filter({ hasText: 'store' })
  await expect(store).toContainText('disk full')
  await expect(store).toContainText('failing')
  await expect(kpi(page)).toContainText('1/2 checks passing')
})

test('AD-DASH-009: the traffic card counts mail that came in and says n/a for what the server does not export', async ({
  page,
}) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const traffic = page.getByRole('region', { name: 'Traffic', exact: true })
  const num = async (metric: string) =>
    Number((await traffic.locator(`[data-metric=${metric}]`).textContent()) ?? 'NaN')
  const before = { mail: await num('messages-in'), sessions: await num('sessions') }
  expect(before.mail).not.toBeNaN()
  const sender = await newUser('traffic')
  const rcpt = await newUser('traffic-rcpt')
  await sendMail({
    port: Number(process.env.ADMIN_E2E_SUBMISSION),
    from: sender.name,
    to: [rcpt.name],
    auth: { username: sender.name, password: sender.password },
  })
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect.poll(() => num('messages-in')).toBeGreaterThan(before.mail)
  await expect.poll(() => num('sessions')).toBeGreaterThan(before.sessions)
  const labels = await traffic.getByRole('term').allTextContents()
  expect(labels).toEqual([
    'Messages in',
    'SMTP sessions',
    'Open connections',
    'Rejected (5xx)',
    'Temporary failures (4xx)',
    'Plugin errors',
  ])
  await expect(traffic.getByRole('definition').last()).toHaveText(/^(n\/a|\d+)$/)
})

test('AD-DASH-010: store jobs: never run, ran a while ago, turned off, failed with and without a success', async ({
  page,
}) => {
  const now = Date.now()
  let maintenance: unknown = null
  await page.route('**/api/v1/store/maintenance', (route) =>
    maintenance === null ? route.continue() : route.fulfill({ json: maintenance }),
  )
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const jobs = page.getByRole('list', { name: 'Storage jobs' })
  // the memory store: the two jobs it has, neither run yet
  await expect(jobs.getByRole('listitem')).toHaveCount(2)
  await expect(jobs.getByRole('listitem').filter({ hasText: 'Blob cleanup' })).toContainText('Has not run yet')
  await expect(jobs.getByRole('listitem').filter({ hasText: 'Trash sweep' })).toContainText('ok')
  maintenance = {
    gc: { lastRunAt: now - 3 * 60_000, lastOkAt: now - 3 * 60_000, lastError: null, intervalMs: 60_000 },
    sweep: { lastRunAt: null, lastOkAt: null, lastError: null, intervalMs: 0 },
    backup: { lastRunAt: now - 7_200_000, lastOkAt: null, lastError: 'no space', intervalMs: 3_600_000 },
  }
  await page.goto('/admin/#/queue')
  await page.goto('/admin/#/dashboard')
  await expect(jobs.getByRole('listitem')).toHaveCount(3)
  await expect(jobs.getByRole('listitem').filter({ hasText: 'Blob cleanup' })).toContainText('Ran 3 min ago')
  await expect(jobs.getByRole('listitem').filter({ hasText: 'Trash sweep' })).toContainText('Turned off')
  const backup = jobs.getByRole('listitem').filter({ hasText: 'Backup' })
  await expect(backup).toContainText('Failed 2 h ago: no space (never succeeded)')
  await expect(backup).toContainText('failing')
})

test('AD-DASH-011: the queue card shows items, size, the oldest, each class and a link to the queue', async ({
  page,
}) => {
  const sender = await newUser('qcard')
  await queueOne(sender)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const card = page.getByRole('region', { name: 'Queue', exact: true })
  const stats = card.getByRole('list').or(card.locator('dl'))
  await expect(card.locator('[data-metric=queue-items]')).not.toHaveText('0')
  await expect(stats.getByText('Size', { exact: true })).toBeVisible()
  await expect(card.getByRole('term').filter({ hasText: /^Oldest$/ })).toBeVisible()
  await expect(
    card
      .getByRole('term')
      .filter({ hasText: /^Class / })
      .first(),
  ).toBeVisible()
  await expect(card.getByRole('definition').filter({ hasText: / UTC \(/ })).toBeVisible()
  await card.getByRole('link', { name: 'Open the queue' }).click()
  await expect(h1(page, 'Queue')).toBeVisible()
})

test('AD-DASH-012: All metrics lists every sample but the buckets, with its labels', async ({ page }) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const details = page.locator('details.metrics-disclosure')
  await expect(details).not.toHaveAttribute('open')
  const summary = details.locator('summary')
  await expect(summary).toContainText('All metrics')
  const declared = Number(/(\d+) series/.exec((await summary.textContent()) ?? '')?.[1])
  await summary.click()
  const table = details.getByRole('table', { name: 'All metrics' })
  await expect(table.getByRole('columnheader')).toHaveText(['Metric', 'Labels', 'Value'])
  const rows = table.locator('tbody tr')
  await expect(rows).toHaveCount(declared)
  const names = await rows.locator('td.mono').first().allTextContents()
  expect(names.length).toBeGreaterThan(0)
  expect((await table.locator('tbody td:first-child').allTextContents()).some((n) => n.endsWith('_bucket'))).toBe(false)
  await expect(table.locator('.label-pill').first()).toHaveText(/^[a-z_]+=.+$/)
})

test('AD-DASH-013: each card says it is loading, and a failed card does not stop the others', async ({
  page,
  watch,
}) => {
  watch.allow(/status of 500/)
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  for (const path of ['readyz', 'metrics', 'queue/stats'])
    await page.route(`**/api/v1/${path}`, async (route) => {
      await gate
      await route.continue()
    })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await expect(page.getByText('Checking…')).toBeVisible()
  await expect(page.getByText('Loading health…')).toBeVisible()
  await expect(page.getByText('Loading metrics…').first()).toBeVisible()
  await expect(page.getByText('Loading queue statistics…')).toBeVisible()
  release()
  await expect(page.getByText('Loading health…')).toHaveCount(0)
  await expect(kpi(page)).toContainText('Ready')
  for (const path of ['readyz', 'metrics', 'queue/stats']) await page.unroute(`**/api/v1/${path}`)

  await page.route('**/api/v1/metrics', (route) => route.fulfill({ status: 500, body: 'metrics are down' }))
  await page.route('**/api/v1/readyz', (route) => route.fulfill({ status: 500, body: 'health is down' }))
  await page.goto('/admin/#/queue')
  await page.reload()
  await page.goto('/admin/#/dashboard')
  await expect(page.getByRole('alert').filter({ hasText: 'metrics are down' })).toBeVisible()
  await expect(page.getByRole('alert').filter({ hasText: 'health is down' })).toBeVisible()
  await expect(kpi(page)).toContainText('Unavailable')
  // the queue card still renders
  await expect(
    page.getByRole('region', { name: 'Queue', exact: true }).locator('[data-metric=queue-items]'),
  ).toBeVisible()
})
