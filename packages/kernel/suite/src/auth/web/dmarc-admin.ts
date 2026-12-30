import type { DirectoryBackend } from 'haraka/sasl'
import type { DomainAlert } from '../../dmarc/alert-store.ts'
import type { DmarcQueries } from '../../dmarc/store.ts'
import type { DirectoryRoute } from './admin.ts'
import { HttpError, json } from './http.ts'

const DEFAULT_DAYS = 30
const MAX_DAYS = 3660

function integer(value: string | null, name: string, fallback: number, max: number): number {
  if (value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new HttpError(400, 'invalid-request', `${name} must be a whole number from 1 to ${max}`)
  return n
}

/**
 * The aggregate DMARC report data of a domain (`directory/domains/:name/dmarc/...`), for the operator and the tenant
 * admin of the domain's tenant; another tenant's domain is a 404, as a missing one. A report is listed under the policy
 * domain it names, so a domain's data includes its subdomains'.
 * - `directory/dmarc`: `{ enabled }`, the server's own switch (`dmarc_reports.ini`), so a page can say that a domain's
 *   switch has no effect while it is off.
 * - `summary?days=`: messages, aligned percent, dispositions, per day and per reporter.
 * - `sources?days=&limit=`: per source IP.
 * - `reports?limit=&before=`: newest first; `next` is the `before` of the next page.
 * - `reports/:id`: one report with its records and their DKIM and SPF results.
 * - `alerts?open=1`: the domain's alerts, newest first; only the open ones with `open=1`. `POST alerts/:id/ack`
 *   acknowledges one.
 *
 * `directory/dmarc/alerts?open=1` lists the alerts of all the domains the caller administers, each with its `domain`.
 */
export function dmarcRoutes(
  find: () => DmarcQueries | undefined,
  directory: DirectoryBackend,
  intake: () => boolean,
): DirectoryRoute[] {
  const queries = (): DmarcQueries => {
    const found = find()
    if (!found) throw new HttpError(404, 'not-found')
    return found
  }
  const route = (
    method: DirectoryRoute['method'],
    path: string,
    run: (q: DmarcQueries, domain: string, ctx: Parameters<DirectoryRoute['run']>[0]) => Promise<unknown>,
  ): DirectoryRoute => ({
    method,
    path: `directory/domains/:name/dmarc/${path}`,
    scope: 'tenant',
    async run(ctx) {
      const q = queries()
      const domain = await directory.domain(ctx.params.name as string, ctx.signal)
      if (!domain || (!ctx.caller.operator && domain.tenant !== ctx.caller.tenant))
        throw new HttpError(404, 'not-found')
      const body = await run(q, domain.name, ctx)
      if (body === null) throw new HttpError(404, 'not-found')
      return json(body)
    },
  })
  const open = (query: URLSearchParams) => query.get('open') === '1'
  const item = ({ domain: _domain, ...rest }: DomainAlert) => rest
  return [
    {
      method: 'GET',
      path: 'directory/dmarc',
      scope: 'tenant',
      async run() {
        queries()
        return json({ enabled: intake() })
      },
    },
    route('GET', 'summary', (q, domain, { query }) =>
      q.summary(domain, integer(query.get('days'), 'days', DEFAULT_DAYS, MAX_DAYS)),
    ),
    route('GET', 'sources', async (q, domain, { query }) => ({
      items: await q.sources(
        domain,
        integer(query.get('days'), 'days', DEFAULT_DAYS, MAX_DAYS),
        integer(query.get('limit'), 'limit', 100, 1000),
      ),
    })),
    route('GET', 'reports', (q, domain, { query }) =>
      q.reports(domain, integer(query.get('limit'), 'limit', 50, 500), query.get('before') ?? undefined),
    ),
    route('GET', 'reports/:id', (q, domain, { params }) => q.report(domain, params.id as string)),
    route('GET', 'alerts', async (q, domain, { query }) => ({
      items: (await q.alerts([domain], open(query))).map(item),
    })),
    route('POST', 'alerts/:id/ack', async (q, domain, { params }) => {
      const acked = await q.ackAlert(domain, params.id as string)
      return acked && item(acked)
    }),
    {
      method: 'GET',
      path: 'directory/dmarc/alerts',
      scope: 'tenant',
      async run({ caller, query, signal }) {
        const q = queries()
        const domains = await directory.admin?.listDomains(caller.operator ? {} : { tenant: caller.tenant }, signal)
        const names = (domains ?? []).map((d) => d.name as string)
        return json({ items: await q.alerts(names, open(query)) })
      },
    },
  ]
}
