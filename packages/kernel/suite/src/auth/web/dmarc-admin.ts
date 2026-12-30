import type { DirectoryBackend } from 'haraka/sasl'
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
 * switch has no effect while it is off.
 * - `summary?days=`: messages, aligned percent, dispositions, per day and per reporter.
 * - `sources?days=&limit=`: per source IP.
 * - `reports?limit=&before=`: newest first; `next` is the `before` of the next page.
 * - `reports/:id`: one report with its records and their DKIM and SPF results.
 */
export function dmarcRoutes(
  find: () => DmarcQueries | undefined,
  directory: DirectoryBackend,
  intake: () => boolean,
): DirectoryRoute[] {
  const route = (
    path: string,
    run: (q: DmarcQueries, domain: string, ctx: Parameters<DirectoryRoute['run']>[0]) => Promise<unknown>,
  ): DirectoryRoute => ({
    method: 'GET',
    path: `directory/domains/:name/dmarc/${path}`,
    scope: 'tenant',
    async run(ctx) {
      const queries = find()
      if (!queries) throw new HttpError(404, 'not-found')
      const domain = await directory.domain(ctx.params.name as string, ctx.signal)
      if (!domain || (!ctx.caller.operator && domain.tenant !== ctx.caller.tenant))
        throw new HttpError(404, 'not-found')
      const body = await run(queries, domain.name, ctx)
      if (body === null) throw new HttpError(404, 'not-found')
      return json(body)
    },
  })
  return [
    {
      method: 'GET',
      path: 'directory/dmarc',
      scope: 'tenant',
      async run() {
        if (!find()) throw new HttpError(404, 'not-found')
        return json({ enabled: intake() })
      },
    },
    route('summary', (q, domain, { query }) =>
      q.summary(domain, integer(query.get('days'), 'days', DEFAULT_DAYS, MAX_DAYS)),
    ),
    route('sources', async (q, domain, { query }) => ({
      items: await q.sources(
        domain,
        integer(query.get('days'), 'days', DEFAULT_DAYS, MAX_DAYS),
        integer(query.get('limit'), 'limit', 100, 1000),
      ),
    })),
    route('reports', (q, domain, { query }) =>
      q.reports(domain, integer(query.get('limit'), 'limit', 50, 500), query.get('before') ?? undefined),
    ),
    route('reports/:id', (q, domain, { params }) => q.report(domain, params.id as string)),
  ]
}
