import http from 'node:http'
import type { AddressInfo } from 'node:net'

export type Handler = (request: Request, signal: AbortSignal) => Promise<Response>

/** A node:http server around a WHATWG handler, as the shared HTTP listener adapts requests (PLAN §Contracts). */
export async function serve(
  handler: Handler,
  port = 0,
  host = '127.0.0.1',
): Promise<{ url: string; close(): Promise<void> }> {
  const sockets = new Set<import('node:net').Socket>()
  const server = http.createServer(async (req, res) => {
    const ac = new AbortController()
    res.on('close', () => ac.abort())
    const url = `http://${req.headers.host ?? host}${req.url ?? '/'}`
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) for (const x of v) headers.append(k, x)
      else if (v !== undefined) headers.set(k, v)
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    const chunks: Buffer[] = []
    try {
      if (hasBody) for await (const c of req) chunks.push(c as Buffer)
    } catch {
      // the client left mid-upload (a page reload); unhandled, the rejection ends the whole server
      return
    }
    let response: Response
    try {
      response = await handler(
        new Request(url, { method: req.method ?? 'GET', headers, body: hasBody ? Buffer.concat(chunks) : null }),
        ac.signal,
      )
    } catch (err) {
      response = new Response(String((err as Error).stack), { status: 500 })
    }
    const out: Record<string, string | string[]> = {}
    for (const [k, v] of response.headers) out[k] = k === 'set-cookie' ? response.headers.getSetCookie() : v
    res.writeHead(response.status, out)
    if (response.body === null || req.method === 'HEAD') {
      res.end()
      return
    }
    const reader = response.body.getReader()
    ac.signal.addEventListener('abort', () => reader.cancel().catch(() => {}), { once: true })
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(value)
      }
    } catch {
      // client went away
    }
    res.end()
  })
  // A loaded client reusing a connection at Node's 5 s keep-alive limit gets ECONNRESET.
  server.keepAliveTimeout = 120_000
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((resolve) => server.listen(port, host, resolve))
  const addr = server.address() as AddressInfo
  return {
    url: `http://${host}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy()
        server.close(() => resolve())
      }),
  }
}

/** A fetch that keeps cookies, as a browser does for one origin. */
export function cookieFetch(): typeof fetch {
  const jar = new Map<string, string>()
  return async (input, init = {}) => {
    const headers = new Headers(init.headers)
    if (jar.size) headers.set('cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '))
    const res = await fetch(input, { ...init, headers, redirect: 'manual' })
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';')
      const eq = (pair as string).indexOf('=')
      const name = (pair as string).slice(0, eq)
      const value = (pair as string).slice(eq + 1)
      if (value === '' || /max-age=0/i.test(c)) jar.delete(name)
      else jar.set(name, value)
    }
    return res
  }
}
