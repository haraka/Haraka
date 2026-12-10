import net from 'node:net'

export type PolicyRequest = Readonly<Record<string, string>>
export type PolicyDecider = (request: PolicyRequest) => string | Promise<string> | 'hang' | 'close'

/**
 * A tiny Postfix policy-delegation server (SMTPD_POLICY_README): reads attribute blocks, answers `action=<decide()>`
 * on the same connection. `hang` sends nothing; `close` drops the connection.
 */
export async function startPolicyServer(decide: PolicyDecider, listen: { path?: string; port?: number } = {}) {
  const requests: PolicyRequest[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    socket.setEncoding('utf8')
    let buf = ''
    socket.on('data', async (d: string) => {
      buf += d
      for (let end = buf.indexOf('\n\n'); end >= 0; end = buf.indexOf('\n\n')) {
        const block = buf.slice(0, end)
        buf = buf.slice(end + 2)
        const request = Object.fromEntries(
          block.split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
        )
        requests.push(request)
        const action = await decide(request)
        if (action === 'hang') return
        if (action === 'close') return void socket.destroy()
        socket.write(`action=${action}\n\n`)
      }
    })
  })
  await new Promise<void>((resolve) =>
    listen.path ? server.listen(listen.path, resolve) : server.listen(listen.port ?? 0, '127.0.0.1', resolve),
  )
  const port = listen.path ? 0 : (server.address() as net.AddressInfo).port
  return {
    socket: listen.path ? `unix:${listen.path}` : `inet:127.0.0.1:${port}`,
    port,
    requests,
    /** Drops every open connection, as a server that closes idle clients does. */
    dropConnections: () => {
      for (const s of sockets) s.destroy()
    },
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * Greylisting, the classic policy service: the first attempt of a (client, sender, recipient) triplet is deferred;
 * a retry after `delayMs` passes.
 */
export function greylist(delayMs: number, now = Date.now): PolicyDecider {
  const seen = new Map<string, number>()
  return (r) => {
    if (r.request !== 'smtpd_access_policy' || r.protocol_state !== 'RCPT') return 'DUNNO'
    const key = `${r.client_address}/${r.sender}/${r.recipient}`
    const first = seen.get(key)
    if (first === undefined) seen.set(key, now())
    if (first === undefined || now() - first < delayMs) return 'DEFER_IF_PERMIT 4.2.0 Greylisted, try again later'
    return 'DUNNO'
  }
}

/** `node conformance/external/policy-server.ts [port]`: a greylisting server on 127.0.0.1 (x-milter range 36000–36999). */
if (import.meta.main) {
  const s = await startPolicyServer(greylist(60_000), { port: Number(process.argv[2] ?? 36_025) })
  process.stdout.write(`[boot] greylisting policy server on ${s.socket}\n`)
}
