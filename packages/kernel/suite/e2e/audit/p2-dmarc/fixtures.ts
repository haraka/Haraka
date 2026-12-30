import { expect, type Page, test as base } from '@playwright/test'
import { dmarcServiceRef } from '../../../src/dmarc/service.ts'
import { gzipMail } from '../../../test/dmarc/support.ts'
import { apiAs, type Bed, startBed } from '../../../test/idn/support/bed.ts'
import { SmtpClient } from '../../../test/idn/support/wire.ts'

export { expect }
export type { Bed }

export const OPERATOR = { username: 'admin@suite.test', password: 'admin-dev-password' }
/** Reports are filed in this account's `DMARC reports` folder. */
const RECEIVER = 'alice@suite.test'
export const ACME = { tenant: 'acme', admin: { username: 'boss@acme.test', password: 'boss-password-1' } }
export const GLOBEX = { tenant: 'globex', admin: { username: 'boss@globex.test', password: 'globex-password-1' } }

export interface BedOptions {
  /** `dmarc_reports.ini [main] enabled`; default true. */
  readonly enabled?: boolean
}

const DAY = 86_400
const startOfDay = (ms: number): number => Math.floor(ms / 1000 / DAY) * DAY

/** The UTC day `n` days ago, as a report period in seconds: it ends at the last second of the day. */
export function dayAgo(n: number, now = Date.now()): { begin: number; end: number } {
  const begin = startOfDay(now) - n * DAY
  return { begin, end: begin + DAY - 1 }
}

export interface Row {
  readonly ip: string
  readonly count: number
  readonly disposition?: 'none' | 'quarantine' | 'reject'
  readonly dkim?: 'pass' | 'fail'
  readonly spf?: 'pass' | 'fail'
}

export interface Report {
  readonly org: string
  readonly id: string
  readonly domain: string
  readonly days: number
  readonly p?: string
  readonly rows: readonly Row[]
}

export function reportXml(r: Report): string {
  const { begin, end } = dayAgo(r.days)
  const rows = r.rows
    .map(
      (row) => `<record><row><source_ip>${row.ip}</source_ip><count>${row.count}</count><policy_evaluated>
<disposition>${row.disposition ?? 'none'}</disposition><dkim>${row.dkim ?? 'pass'}</dkim><spf>${row.spf ?? 'pass'}</spf>
</policy_evaluated></row><identifiers><header_from>${r.domain}</header_from></identifiers>
<auth_results><dkim><domain>${r.domain}</domain><result>${row.dkim ?? 'pass'}</result><selector>s1</selector></dkim>
<spf><domain>${r.domain}</domain><result>${row.spf ?? 'pass'}</result></spf></auth_results></record>`,
    )
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?><feedback><report_metadata><org_name>${r.org}</org_name>
<email>noreply@${r.org.toLowerCase().replaceAll(' ', '')}.example</email><report_id>${r.id}</report_id>
<date_range><begin>${begin}</begin><end>${end}</end></date_range></report_metadata>
<policy_published><domain>${r.domain}</domain><adkim>r</adkim><aspf>r</aspf><p>${r.p ?? 'none'}</p><sp>none</sp><pct>100</pct></policy_published>
${rows}</feedback>`
}

/** The seed of the data tests, old report first (the list shows the last to arrive first): 40 messages 20 days ago, 120 in the last 7 days (8 failing). */
export const SEED = (domain: string): Report[] => [
  { org: 'Yahoo', id: `y-${domain}`, domain, days: 20, rows: [{ ip: '203.0.113.7', count: 40 }] },
  {
    org: 'google.com',
    id: `g-${domain}`,
    domain,
    days: 2,
    rows: [
      { ip: '203.0.113.7', count: 100 },
      { ip: '198.51.100.23', count: 8, disposition: 'quarantine', dkim: 'fail', spf: 'fail' },
      { ip: '192.0.2.44', count: 12, spf: 'fail' },
    ],
  },
]

async function send(bed: Bed, rcpt: string, message: string): Promise<void> {
  const c = await SmtpClient.connect(bed.port('mx'))
  try {
    await c.ehlo()
    expect((await c.cmd('MAIL FROM:<noreply@reporter.example.net>')).text).toMatch(/^250 /)
    expect((await c.cmd(`RCPT TO:<${rcpt}>`)).text).toMatch(/^250 /)
    expect((await c.data(message)).text).toMatch(/^250 /)
  } finally {
    c.close()
  }
}

/** Delivers a report as the mail a provider sends, to the `rua` address of the domain. */
export async function deliver(bed: Bed, r: Report): Promise<void> {
  const mail = gzipMail(Buffer.from(reportXml(r)), {
    subject: `Report Domain: ${r.domain} Submitter: ${r.org} Report-ID: <${r.id}>`,
  })
  await send(bed, `postmaster@${r.domain}`, mail.toString().replace('dmarc@example.com', `postmaster@${r.domain}`))
}

export interface DomainOptions {
  readonly tenant?: string
  /** The domain's own switch; default on. */
  readonly reports?: boolean
  /** Publish a DMARC record that names the domain's postmaster as `rua`; default true. */
  readonly rua?: boolean
  readonly p?: string
}

/** A local domain whose `postmaster@` delivers to the receiving account, with its DMARC record in the test zone. */
export async function addDomain(bed: Bed, name: string, o: DomainOptions = {}): Promise<void> {
  const op = bed.operator
  const put = await op.raw('PUT', `/directory/domains/${name}`, {
    kind: 'local',
    tenant: o.tenant ?? null,
    ...(o.reports === false ? {} : { dmarcReports: true }),
  })
  expect(put.status).toBe(200)
  const alias = await op.raw('PUT', `/directory/aliases/postmaster@${name}`, { targets: [RECEIVER] })
  expect(alias.ok).toBe(true)
  if (o.rua !== false)
    bed.zone.publish(`_dmarc.${name}`, 'TXT', `v=DMARC1; p=${o.p ?? 'none'}; rua=mailto:postmaster@${name}`)
}

/** Delivers the reports, waits until the domain lists all of them, and evaluates its alerts (a delivery does it at most every ten minutes). */
export async function seed(bed: Bed, domain: string, reports: readonly Report[] = SEED(domain)): Promise<void> {
  for (const r of reports) await deliver(bed, r)
  await expect
    .poll(
      async () =>
        (
          (await (await bed.operator.raw('GET', `/directory/domains/${domain}/dmarc/reports`)).json()) as {
            items: unknown[]
          }
        ).items.length,
      { timeout: 20_000 },
    )
    .toBe(reports.length)
  await bed.server.services.get(dmarcServiceRef).alerts.evaluate(domain)
}

/** Alerts need few messages here so a small seed opens them. */
const INI = (enabled: boolean) => `[main]\nenabled=${enabled}\n[alerts]\nfail_source_messages=5\nenforce_messages=5\n`

export interface WorkerFixtures {
  bedOptions: BedOptions
  bed: Bed
}

export const test = base.extend<object, WorkerFixtures>({
  bedOptions: [{}, { option: true, scope: 'worker' }],
  bed: [
    async ({ bedOptions }, use) => {
      const bed = await startBed({ files: { 'dmarc_reports.ini': INI(bedOptions.enabled ?? true) } })
      for (const t of [ACME, GLOBEX]) {
        await bed.operator.directory.putTenant({ id: t.tenant, name: t.tenant })
        await bed.operator.directory.putDomain({ name: `${t.tenant}.test`, tenant: t.tenant, kind: 'local' })
        await bed.operator.directory.createPrincipal({
          name: t.admin.username,
          emails: [t.admin.username],
          tenant: t.tenant,
          roles: ['tenant-admin'],
          password: t.admin.password,
        })
      }
      await use(bed)
      await bed.close()
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  baseURL: async ({ bed }, use) => use(bed.url),
})

/** Signs in to the admin app, in `lang` when given (the address decides the language of the whole visit). */
export async function signIn(
  page: Page,
  who: { username: string; password: string },
  lang?: 'en' | 'fr-CA',
): Promise<void> {
  await page.goto(lang ? `/admin/?lang=${lang}` : '/admin/')
  await page.locator('input[name=username]').fill(who.username)
  await page.locator('input[name=password]').fill(who.password)
  await page.locator('form.login-card button.primary').click()
  await expect(page.locator('#page-title')).toBeVisible()
}

export { apiAs }
