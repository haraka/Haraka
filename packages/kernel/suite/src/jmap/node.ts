import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { JmapServer } from './server.ts'

function resolveRequestUrl(rawUrl: string | undefined, base: string): URL {
  const origin = new URL(base)
  if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash || !origin.host) {
    throw new RangeError('invalid request origin')
  }
  const raw = rawUrl ?? '/'
  if (raw.startsWith('/')) return new URL(`${origin.origin}${raw}`)
  const abs = new URL(raw)
  if ((abs.protocol !== 'http:' && abs.protocol !== 'https:') || abs.host !== origin.host) {
    throw new RangeError('foreign request target')
  }
  return new URL(`${origin.origin}${abs.pathname}${abs.search}`)
}

/** WHATWG Request from a node:http request (the shared listener does the same in `haraka`). */
export function toRequest(req: IncomingMessage, base: string, signal: AbortSignal): Request {
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers))
    if (Array.isArray(v)) for (const x of v) headers.append(k, x)
    else if (v !== undefined) headers.set(k, v)
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
  return new Request(resolveRequestUrl(req.url, base), {
    method: req.method ?? 'GET',
    headers,
    signal,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: 'half' } : {}),
  } as RequestInit)
}

/** A full socket either drains or closes; 'drain' alone never comes once the client is gone. */
const drainOrClose = (res: ServerResponse) =>
  new Promise<void>((resolve) => {
    const done = () => {
      res.off('drain', done)
      res.off('close', done)
      resolve()
    }
    res.on('drain', done)
    res.on('close', done)
  })

export async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers))
  if (!response.body) {
    res.end()
    return
  }
  if (response.headers.get('content-type')?.startsWith('text/event-stream')) res.flushHeaders()
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    // leaving the loop cancels the body, so a gone client stops the stream behind it
    if (res.destroyed) break
    if (!res.write(chunk)) await drainOrClose(res)
  }
  res.end()
}

/**
 * A standalone node:http server for the JMAP routes and the RFC 8887 upgrade: tests, the conformance runners and
 * embedders without the `haraka` listener.
 */
export function serveJmap(jmap: JmapServer): Server {
  const server = createServer((req, res) => {
    const ac = new AbortController()
    res.on('close', () => ac.abort())
    const base = `http://${req.headers.host ?? 'localhost'}`
    let request: Request
    try {
      request = toRequest(req, base, ac.signal)
    } catch {
      res.writeHead(400).end()
      return
    }
    jmap
      .handle(request, ac.signal, { ip: req.socket.remoteAddress ?? '', secure: false })
      .then((response) => writeResponse(res, response))
      .catch(() => {
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
  })
  server.on('upgrade', (req, socket, head) => {
    jmap.upgrade(req, socket, head).catch(() => socket.destroy())
  })
  return server
}
