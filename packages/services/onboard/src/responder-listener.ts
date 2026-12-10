import http from 'node:http'
import { listenTcp } from '@haraka/wire'
import { type HttpMount, parseRequestUrl } from 'haraka'

export interface ResponderListener {
  readonly port: number
  close(): Promise<void>
}

/**
 * A plain-HTTP listener for ACME HTTP-01 (RFC 8555 §8.3 always validates on port 80) when the shared listener is on
 * another port. Challenge paths go to the responder; every other request is redirected to HTTPS.
 */
export async function listenForChallenges(address: string, responder: HttpMount): Promise<ResponderListener> {
  const m = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(address)
  if (!m) throw new Error(`onboard.ini [acme] listen: expected host:port, got ${address}`)
  const host = (m[1] ?? m[2]) as string
  const server = http.createServer(async (req, res) => {
    const url = parseRequestUrl(req.url, req.headers.host, false)
    if (url === null) {
      res.writeHead(400).end()
      return
    }
    if (!url.pathname.startsWith(`${responder.prefix}/`) && url.pathname !== responder.prefix) {
      const targetPath = `/${url.pathname.replace(/^\/+/, '')}`
      res.writeHead(301, { location: `https://${url.hostname}${targetPath}${url.search}` }).end()
      return
    }
    try {
      const answer = await responder.handle(new Request(url, { method: req.method ?? 'GET' }), undefined)
      res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()))
    } catch {
      // node:http does not await this handler, so a throw here would be an unhandled rejection
      res.writeHead(500).end()
    }
  })
  const port = await listenTcp(server, { host, port: Number(m[3]) })
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
