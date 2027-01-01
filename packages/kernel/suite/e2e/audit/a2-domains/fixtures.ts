import { expect, type Page, test as base } from '@playwright/test'
import { ApiClient } from '../../../src/admin-ui/api.ts'
import { AuthClient } from '../../../src/admin-ui/auth.ts'
import { DirectoryApi } from '../../../src/admin-ui/directory.ts'
import { ListsApi } from '../../../src/admin-ui/lists.ts'
import { OnboardApi } from '../../../src/admin-ui/onboard.ts'
import { ServerApi } from '../../../src/admin-ui/server-api.ts'
import { cookieFetch } from '../../../test/admin-ui/support/http.ts'
import { resetHttps } from './support/onboard-service.ts'
import { type AuditOptions, type AuditSuite, OPERATOR, ROUTE53_KEY, startAuditSuite } from './support/suite.ts'

export { OPERATOR }
export const TENANT = { id: 'acme', name: 'Acme Inc', domain: 'acme.test' }
export const TENANT_ADMIN = { username: 'boss@acme.test', password: 'boss-password' }
export const GLOBEX = { id: 'globex', name: 'Globex', domain: 'globex.test' }
export const GLOBEX_ADMIN = { username: 'boss@globex.test', password: 'globex-password' }

/** Clears the suite's test DNS zone: tests of one file share one server, and some records (the PTR) are shared. */
export async function clearZone(suite: AuditSuite): Promise<void> {
  expect((await fetch(`${suite.url}/__test/dns`, { method: 'DELETE' })).ok).toBe(true)
  resetHttps()
}

export const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`

export interface Api {
  readonly directory: DirectoryApi
  readonly onboard: OnboardApi
  readonly lists: ListsApi
  readonly auth: AuthClient
  /** An authenticated GET/POST/PUT/DELETE of the admin API, for what the typed clients do not wrap. */
  readonly raw: (method: string, path: string, body?: unknown) => Promise<Response>
}

/** The operator's clients, outside the browser, for set-up and for reading what the server stored. */
export async function apiAs(url: string, who: { username: string; password: string }): Promise<Api> {
  const f = cookieFetch(url)
  const auth = new AuthClient(`${url}/auth`, f)
  await auth.login(who)
  const api = new ApiClient({ base: `${url}/api/v1`, csrf: auth.csrf, fetch: f })
  return {
    directory: new DirectoryApi(api),
    onboard: new OnboardApi(api),
    lists: new ListsApi(api, new ServerApi(api)),
    auth,
    raw: (method, p, body) =>
      f(`${url}/api/v1${p}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-csrf-token': auth.csrf() ?? '' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
  }
}

export interface Fixtures {
  /** Console messages and failed requests that a test expects (matched against the message). */
  expectedErrors: { patterns: RegExp[] }
}

export interface WorkerFixtures {
  /** Per file: `test.use({ auditOptions: {...} })`. */
  auditOptions: AuditOptions
  /** Seed the `acme` tenant (domain, tenant admin) and `globex`. Default true. */
  seedTenants: boolean
  suite: AuditSuite
  operator: Api
}

interface Collected {
  readonly errors: string[]
}

export const test = base.extend<Fixtures & { collected: Collected }, WorkerFixtures>({
  auditOptions: [{}, { option: true, scope: 'worker' }],
  seedTenants: [true, { option: true, scope: 'worker' }],
  expectedErrors: [{ patterns: [] }, { option: true }],
  suite: [
    async ({ auditOptions, seedTenants }, use) => {
      const suite = await startAuditSuite(auditOptions)
      if (seedTenants) {
        const op = await apiAs(suite.url, OPERATOR)
        for (const t of [
          { ...TENANT, admin: TENANT_ADMIN },
          { ...GLOBEX, admin: GLOBEX_ADMIN },
        ]) {
          await op.directory.putTenant({ id: t.id, name: t.name })
          await op.directory.putDomain({ name: t.domain, tenant: t.id, kind: 'local' })
          await op.directory.createPrincipal({
            name: t.admin.username,
            emails: [t.admin.username],
            tenant: t.id,
            roles: ['tenant-admin'],
            password: t.admin.password,
          })
        }
      }
      await use(suite)
      await suite.close()
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  operator: [async ({ suite }, use) => use(await apiAs(suite.url, OPERATOR)), { scope: 'worker' }],
  baseURL: async ({ suite }, use) => use(suite.url),
  // every page of every test: no uncaught errors, console errors, CSP violations, failed or 5xx requests
  collected: [
    async ({ page, expectedErrors }, use) => {
      const errors: string[] = []
      const expected = (s: string) => expectedErrors.patterns.some((r) => r.test(s))
      const note = (s: string) => {
        if (!expected(s)) errors.push(s)
      }
      page.on('pageerror', (e) => note(`pageerror: ${e.message}`))
      page.on('console', (m) => {
        // resource errors the test provokes on purpose (4xx answers) log with their status
        if (m.type() === 'error' && !/status of (400|401|403|404|409|429)/.test(m.text())) note(`console: ${m.text()}`)
      })
      // Chromium reports a bodiless 204 it already delivered as ERR_ABORTED; the page got its answer
      const answered = new WeakSet<object>()
      page.on('requestfailed', (r) => {
        if (!answered.has(r)) note(`requestfailed: ${r.method()} ${r.url()} ${r.failure()?.errorText}`)
      })
      page.on('response', (r) => {
        answered.add(r.request())
        if (r.status() >= 500) note(`http ${r.status()}: ${r.request().method()} ${r.url()}`)
      })
      await use({ errors })
      expect(errors, 'console errors, page errors and failed requests').toEqual([])
    },
    { auto: true },
  ],
})

export { expect }

export async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/admin/')
  await page.getByLabel('Username or email').fill(username)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
}

export const nav = (page: Page) => page.getByRole('navigation', { name: 'Sections' })

/** Publishes records in the suite's test DNS zone. */
export async function publish(
  suite: AuditSuite,
  records: readonly { name: string; type: string; value: string }[],
): Promise<void> {
  const res = await fetch(`${suite.url}/__test/dns`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ records }),
  })
  expect(res.ok).toBe(true)
}

/** The zone's SOA and NS, so name-server checks (DKIM activation, DNS host detection) find a zone. */
export const zoneRecords = (domain: string, ns = 'ns1.example.test') => [
  { name: domain, type: 'SOA', value: `${ns} hostmaster.example.test 1 900` },
  { name: domain, type: 'NS', value: ns },
]

/** The table row of a domain (its link names it exactly; an alias row also contains the name it points at). */
export const domainRow = (page: Page, domain: string) =>
  page
    .getByRole('table', { name: 'Domains' })
    .getByRole('row')
    .filter({ has: page.getByRole('link', { name: domain, exact: true }) })

const EVIDENCE = '/Users/matt/Dev/research/haraka-e2e-audit-2026/evidence/a2-domains'

/** A screenshot for the audit report, named by the bug it shows. */
export const evidence = (page: Page, bug: string, fullPage = false) =>
  page.screenshot({ path: `${EVIDENCE}/${bug}.png`, fullPage })

export interface Mail {
  readonly subject: string
  readonly from: string
  readonly to: readonly string[]
  readonly text: string
}

interface JmapEmail {
  subject: string
  from?: { email: string }[]
  to?: { email: string }[]
  textBody?: { partId: string }[]
  bodyValues?: Record<string, { value: string }>
}

/** The mail in an account's mailboxes, read over JMAP (the suite must run the `jmap` service). */
export async function mailOf(suite: AuditSuite, who: { username: string; password: string }): Promise<Mail[]> {
  const basic = `Basic ${Buffer.from(`${who.username}:${who.password}`).toString('base64')}`
  const session = (await (
    await fetch(`${suite.url}/.well-known/jmap`, { headers: { authorization: basic } })
  ).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail']
  const res = await fetch(`${suite.url}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basic, 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/query', { accountId }, 'q'],
        [
          'Email/get',
          {
            accountId,
            '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
            properties: ['subject', 'from', 'to', 'textBody', 'bodyValues'],
            fetchTextBodyValues: true,
          },
          'g',
        ],
      ],
    }),
  })
  const body = (await res.json()) as {
    methodResponses: [string, { list?: JmapEmail[] }, string][]
  }
  const list = body.methodResponses.find((m) => m[0] === 'Email/get')?.[1].list ?? []
  return list.map((e) => ({
    subject: e.subject,
    from: e.from?.[0]?.email ?? '',
    to: (e.to ?? []).map((a) => a.email),
    text: (e.textBody ?? []).map((p) => e.bodyValues?.[p.partId]?.value ?? '').join('\n'),
  }))
}

/** The wizard path of a publish: save the Route 53 keys, preview, apply; the dialog that waits for the records. */
const card = (page: Page) => page.getByRole('region', { name: 'Publish DNS records' })

export async function publishAll(page: Page, domain: string) {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}/dns`)
  await card(page).getByLabel('Access key ID').fill(ROUTE53_KEY.accessKeyId)
  await card(page).getByLabel('Secret access key').fill(ROUTE53_KEY.secretAccessKey)
  await card(page).getByRole('button', { name: 'Save credentials' }).click()
  await card(page).getByRole('button', { name: 'Preview changes' }).click()
  await card(page)
    .getByRole('button', { name: /^Apply \d+ changes?$/ })
    .click()
  return page.getByRole('dialog', { name: 'Publishing DNS records' })
}

/** A local domain with a SOA in the test zone and a Route 53 hosted zone of its own to publish into. */
export async function route53Domain(suite: AuditSuite, operator: Api) {
  const domain = `${unique('cert')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await publish(suite, zoneRecords(domain, 'ns-7.awsdns-07.com'))
  expect((await operator.raw('DELETE', `/onboard/domains/${domain}/publish/credentials`)).status).toBe(204)
  const zone = { id: `Z${unique('')}`.toUpperCase(), name: domain, sets: [] }
  expect((await fetch(`${suite.url}/__test/route53`, { method: 'POST', body: JSON.stringify(zone) })).ok).toBe(true)
  return domain
}
