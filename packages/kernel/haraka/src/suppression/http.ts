import { HarakaError, type SuppressionList, type SuppressionReason, type TenantId } from '#core'
import { type DisplayLocale, fillSlots, loadCatalogs, negotiate, type Part, PSEUDO_LOCALE } from '#i18n'
import { csvField, parseCsv } from './csv.ts'
import { MAX_PAGE, REASONS } from './store.ts'
import { readUnsubscribeToken } from './token.ts'
import { unsubscribePage } from './unsubscribe.i18n.ts'

/** The admin API prefix. */
export const ADMIN_PREFIX = '/api/v1/suppression'
/** The one-click unsubscribe prefix (RFC 8058) on the shared HTTP listener. */
export const UNSUBSCRIBE_PREFIX = '/unsubscribe'
/** Rows one import takes: each is a write, and a request must finish while the client waits. */
export const MAX_IMPORT_ROWS = 50_000
const MAX_TENANT = 128

const json = (body: unknown, status = 200) =>
  new Response(`${JSON.stringify(body)}\n`, { status, headers: { 'content-type': 'application/json' } })
const problem = (status: number, error: string) => json({ error }, status)

class BadRequest extends Error {}

function tenantOf(url: URL): TenantId | null {
  const t = url.searchParams.get('tenant') ?? ''
  if (t.length > MAX_TENANT) throw new BadRequest(`tenant is longer than ${MAX_TENANT}`)
  return t === '' ? null : (t as TenantId)
}

function reasonOf(value: unknown, fallback?: SuppressionReason): SuppressionReason {
  if ((value === undefined || value === null || value === '') && fallback) return fallback
  if (!REASONS.includes(value as SuppressionReason)) throw new BadRequest(`reason must be one of ${REASONS.join(', ')}`)
  return value as SuppressionReason
}

/** An ISO 8601 time or epoch ms; empty for none. */
function expiresOf(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const ms = typeof value === 'number' ? value : Date.parse(String(value))
  if (!Number.isFinite(ms)) throw new BadRequest(`expires ${String(value)} is not a time`)
  return ms
}

const iso = (ms: number | null) => (ms === null ? '' : new Date(ms).toISOString())

/** `/api/v1/suppression`: list, add, remove, CSV import and export, and minting unsubscribe URLs. */
export function suppressionAdminHandler(list: SuppressionList) {
  const add = async (tenant: TenantId | null, target: unknown, reason: unknown, source: unknown, expires: unknown) => {
    if (typeof target !== 'string') throw new BadRequest('target is required')
    return list.add({
      tenant,
      target,
      reason: reasonOf(reason, 'manual'),
      source: typeof source === 'string' && source !== '' ? source.slice(0, 200) : 'admin',
      expires: expiresOf(expires),
    })
  }

  async function routes(request: Request, url: URL, sub: string): Promise<Response> {
    const tenant = tenantOf(url)
    const method = request.method
    if (sub === '' && method === 'GET') {
      const q = url.searchParams
      const reason = q.get('reason')
      return json(
        await list.list({
          tenant,
          ...(reason ? { reason: reasonOf(reason) } : {}),
          ...(q.get('search') ? { search: q.get('search') as string } : {}),
          ...(q.get('after') ? { after: q.get('after') as string } : {}),
          limit: Math.min(Number(q.get('limit')) || 100, MAX_PAGE),
        }),
      )
    }
    if (sub === '' && method === 'POST') {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
      if (body === null || typeof body !== 'object') throw new BadRequest('the body must be a JSON object')
      return json(await add(tenant, body.target, body.reason, body.source, body.expires), 201)
    }
    if (sub === '/export' && method === 'GET') return exportCsv(list, tenant)
    if (sub === '/import' && method === 'POST') {
      const rows = parseCsv(await request.text())
      if (rows[0]?.[0]?.trim().toLowerCase() === 'target') rows.shift()
      if (rows.length > MAX_IMPORT_ROWS) throw new BadRequest(`at most ${MAX_IMPORT_ROWS} rows per import`)
      let added = 0
      const invalid: { line: number; error: string }[] = []
      for (const [i, [target, reason, source, expires]] of rows.entries()) {
        try {
          await add(tenant, target?.trim(), reason?.trim(), source?.trim() || 'import', expires?.trim())
          added++
        } catch (err) {
          if (!(err instanceof BadRequest || err instanceof HarakaError)) throw err
          if (invalid.length < 100) invalid.push({ line: i + 1, error: err.message })
        }
      }
      return json({ added, invalid })
    }
    if (sub === '/unsubscribe-url' && method === 'GET') {
      const address = url.searchParams.get('address') ?? ''
      if (!address.includes('@')) throw new BadRequest('address is required')
      return json({ url: list.unsubscribeUrl(tenant, address) })
    }
    if (sub.startsWith('/') && method === 'DELETE') {
      let target: string
      try {
        target = decodeURIComponent(sub.slice(1))
      } catch {
        throw new BadRequest('the target is not percent-encoded UTF-8')
      }
      const removed = await list.remove(tenant, target)
      return removed ? new Response(null, { status: 204 }) : problem(404, 'no such entry')
    }
    return problem(404, 'not found')
  }

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    try {
      return await routes(request, url, url.pathname.slice(ADMIN_PREFIX.length).replace(/\/$/, ''))
    } catch (err) {
      if (err instanceof BadRequest) return problem(400, err.message)
      if (err instanceof HarakaError && err.code === 'SUPPRESSION_INVALID') return problem(400, err.message)
      throw err
    }
  }
}

function exportCsv(list: SuppressionList, tenant: TenantId | null): Response {
  const encoder = new TextEncoder()
  let after: string | undefined
  let started = false
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!started) {
        started = true
        controller.enqueue(encoder.encode('target,reason,source,created,expires\r\n'))
      }
      const page = await list.list({ tenant, limit: MAX_PAGE, ...(after === undefined ? {} : { after }) })
      const lines = page.entries.map((e) =>
        [e.target, e.reason, e.source, iso(e.created), iso(e.expires)].map(csvField).join(','),
      )
      if (lines.length) controller.enqueue(encoder.encode(`${lines.join('\r\n')}\r\n`))
      if (page.next === null) controller.close()
      else after = page.next
    },
  })
  return new Response(body, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="suppression${tenant ? `-${tenant.replace(/[^\w.-]/g, '_')}` : ''}.csv"`,
    },
  })
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

/** A message with its slots filled by trusted markup; the text around them is escaped. */
const markup = (parts: readonly Part[], slots: { readonly [slot: string]: string }) =>
  fillSlots(
    parts.map((p) => (typeof p === 'string' ? escapeHtml(p) : p)),
    slots,
  ).join('')

/** `?lang=`, then `Accept-Language`: the recipient is no user, so no setting or default applies. */
function pageLocale(request: Request, url: URL): DisplayLocale {
  const explicit = url.searchParams.get('lang')
  if (explicit?.toLowerCase() === PSEUDO_LOCALE.toLowerCase()) return PSEUDO_LOCALE
  return negotiate({ explicit, accept: request.headers.get('accept-language') })
}

const page = (locale: DisplayLocale, status: number, title: string, body: string) =>
  new Response(
    `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem"><h1>${escapeHtml(title)}</h1>${body}</body></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-language': locale === PSEUDO_LOCALE ? 'en' : locale,
        vary: 'Accept-Language',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
        'referrer-policy': 'no-referrer',
      },
    },
  )

/**
 * RFC 8058 one-click unsubscribe. A POST to the URL (the mail client's, or the page's button) adds an `unsubscribe`
 * entry. A GET only shows the button: link scanners and prefetchers fetch URLs in mail, and must not unsubscribe.
 */
export function unsubscribeHandler(list: SuppressionList, secret: string) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const token = url.pathname.slice(UNSUBSCRIBE_PREFIX.length + 1)
    const who = readUnsubscribeToken(secret, token)
    const locale = pageLocale(request, url)
    await loadCatalogs(locale, [unsubscribePage.name])
    const say = unsubscribePage.in(locale)
    if (who === null) {
      const invalid = say.t('invalid.body')
      return page(locale, 404, say.t('invalid.title'), `<p>${escapeHtml(invalid)}</p>`)
    }
    const address = { address: `<strong>${escapeHtml(who.address)}</strong>` }
    if (request.method === 'POST') {
      await list.add({ tenant: who.tenant, target: who.address, reason: 'unsubscribe', source: 'unsubscribe' })
      const done = markup(say.parts('done.body'), address)
      return page(locale, 200, say.t('done.title'), `<p>${done}</p>`)
    }
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD, POST' } })
    const ask = markup(say.parts('ask.body'), address)
    const button = escapeHtml(say.t('ask.button'))
    return page(
      locale,
      200,
      say.t('ask.title'),
      `<p>${ask}</p><form method="post"><button type="submit">${button}</button></form>`,
    )
  }
}
