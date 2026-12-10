import http from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * An in-process Cloudflare v4 DNS API for the onboard client's tests: zones by name, paged DNS record listing with
 * `type`/`name` filters, create, patch and delete, behind one API token.
 */

export interface FakeCfRecord {
  id: string
  type: string
  name: string
  content: string
  ttl: number
  proxied?: boolean
  priority?: number
  data?: Record<string, string | number>
}

export interface FakeCfZone {
  readonly id: string
  readonly name: string
  records: FakeCfRecord[]
}

export interface FakeCloudflare {
  /** The API base (`…/client/v4`). */
  readonly url: string
  readonly zones: FakeCfZone[]
  readonly requests: string[]
  close(): Promise<void>
}

export interface FakeCloudflareOptions {
  readonly token: string
  readonly zones: FakeCfZone[]
  readonly perPage?: number
  readonly onChange?: (zone: FakeCfZone) => void
}

export async function startFakeCloudflare(o: FakeCloudflareOptions): Promise<FakeCloudflare> {
  const requests: string[] = []
  let next = 1
  const send = (res: http.ServerResponse, status: number, body: object) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const ok = (res: http.ServerResponse, result: unknown, info?: object) =>
    send(res, 200, { success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) })
  const fail = (res: http.ServerResponse, status: number, code: number, message: string) =>
    send(res, status, { success: false, errors: [{ code, message }], messages: [], result: null })

  const handle = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => {
    const url = new URL(req.url ?? '/', 'http://fake')
    const path = url.pathname.replace(/^\/client\/v4/, '')
    requests.push(`${req.method} ${path}`)
    if (req.headers.authorization !== `Bearer ${o.token}`) return fail(res, 403, 10000, 'Authentication error')
    if (path === '/zones')
      return ok(
        res,
        o.zones.filter((z) => z.name === url.searchParams.get('name')),
      )
    const m = /^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/.exec(path)
    const zone = o.zones.find((z) => z.id === m?.[1])
    if (!m || !zone) return fail(res, 404, 7003, 'Could not route to the zone')
    const recordId = m[2]
    if (req.method === 'GET') {
      const type = url.searchParams.get('type')
      const name = url.searchParams.get('name')
      const all = zone.records.filter((r) => (!type || r.type === type) && (!name || r.name === name))
      const perPage = Math.min(Number(url.searchParams.get('per_page') ?? 100), o.perPage ?? 100)
      const page = Number(url.searchParams.get('page') ?? 1)
      return ok(res, all.slice((page - 1) * perPage, page * perPage), {
        page,
        per_page: perPage,
        total_pages: Math.max(1, Math.ceil(all.length / perPage)),
        count: all.length,
      })
    }
    if (req.method === 'POST') {
      const r = { id: `rec${next++}`, ...(JSON.parse(body) as Omit<FakeCfRecord, 'id'>) }
      if (r.type === 'SRV' || r.type === 'TLSA') r.content = Object.values(r.data ?? {}).join(' ')
      if (r.type === 'CNAME' && zone.records.some((x) => x.name === r.name))
        return fail(res, 400, 81053, 'An A, AAAA, or CNAME record with that host already exists.')
      zone.records.push(r)
      o.onChange?.(zone)
      return ok(res, r)
    }
    const at = zone.records.findIndex((r) => r.id === recordId)
    if (at === -1) return fail(res, 404, 81044, 'Record does not exist.')
    if (req.method === 'PATCH') {
      zone.records[at] = { ...(zone.records[at] as FakeCfRecord), ...(JSON.parse(body) as Partial<FakeCfRecord>) }
      o.onChange?.(zone)
      return ok(res, zone.records[at])
    }
    zone.records.splice(at, 1)
    o.onChange?.(zone)
    return ok(res, { id: recordId })
  }

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => handle(req, res, Buffer.concat(chunks).toString('utf8')))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/client/v4`,
    zones: o.zones,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
