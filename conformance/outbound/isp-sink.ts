import net from 'node:net'
import type { Reply } from '@haraka/core'
import type { Zone } from './fake-dns.ts'

/** What one simulated provider site does with a command; undefined: the usual 2xx/354. */
export type IspBehaviour = (
  command: 'MAIL' | 'RCPT' | 'DATA-END',
  session: { readonly ehlo: string; readonly connection: number },
  /** The command's argument (`<user@domain>` for RCPT); empty for DATA-END. */
  arg: string,
) => Reply | undefined

export interface IspSiteSpec {
  readonly name: string
  /** MX host names; every domain of the site lists all of them. */
  readonly mx: readonly string[]
  readonly domains: number
  /** The listener's address and the A record of the MX hosts; default 127.0.0.1. */
  readonly address?: string
  /** Default 0: the OS picks one (`ports`). */
  readonly port?: number
}

export interface IspSite {
  readonly name: string
  readonly port: number
  readonly domains: readonly string[]
  /** Replaced at any time; the next command gets the new behaviour. */
  behaviour: IspBehaviour
  /** Held before the reply to the end of data, to keep connections open. */
  holdMs: number
  readonly stats: {
    connections: number
    open: number
    peak: number
    /** Accepted messages by the client's EHLO name. */
    readonly accepted: Map<string, number>
    /** Commands answered 4xx/5xx by the behaviour, by EHLO name. */
    readonly refused: Map<string, number>
  }
}

export interface IspSink {
  readonly sites: ReadonlyMap<string, IspSite>
  /** DNS for every domain (MX to the site's hosts) and every MX host (127.0.0.1). */
  readonly zone: Zone
  /** The port to dial per MX host name. */
  readonly ports: Readonly<Record<string, number>>
  close(): Promise<void>
}

const format = (r: Reply) =>
  r.lines
    .map((l, i) => `${r.code}${i < r.lines.length - 1 ? '-' : ' '}${r.enhanced ? `${r.enhanced} ` : ''}${l}\r\n`)
    .join('')

/**
 * A simulated ISP for outbound shaping oracles: several provider sites, each one SMTP listener on 127.0.0.1 behind
 * its own MX host names, serving many recipient domains (as Google serves every Workspace domain). Each site counts
 * connections (open, peak, total) and answers by a behaviour the test switches at will: throttling (421 4.7.28),
 * blocks for one sending identity, greylisting. The client's EHLO name tells sources apart, as a provider tells
 * sending IPs apart.
 */
export async function startIspSink(specs: readonly IspSiteSpec[]): Promise<IspSink> {
  const sites = new Map<string, IspSite>()
  const servers: net.Server[] = []
  const sockets = new Set<net.Socket>()
  const zone: Record<string, Zone[string]> = {}
  const ports: Record<string, number> = {}
  for (const spec of specs) {
    const site: IspSite = {
      name: spec.name,
      port: 0,
      domains: Array.from({ length: spec.domains }, (_, i) => `d${i}.${spec.name}.example`),
      behaviour: () => undefined,
      holdMs: 0,
      stats: { connections: 0, open: 0, peak: 0, accepted: new Map(), refused: new Map() },
    }
    const server = net.createServer((socket) => serve(socket, site))
    const address = spec.address ?? '127.0.0.1'
    await new Promise<void>((resolve) => server.listen(spec.port ?? 0, address, resolve))
    Object.assign(site, { port: (server.address() as net.AddressInfo).port })
    servers.push(server)
    sites.set(spec.name, site)
    for (const mx of spec.mx) {
      zone[mx] = { A: [address] }
      ports[mx] = site.port
    }
    for (const d of site.domains) zone[d] = { MX: spec.mx.map((exchange, i) => ({ exchange, priority: 10 + i })) }
  }

  function serve(socket: net.Socket, site: IspSite): void {
    sockets.add(socket)
    const s = site.stats
    const session = { ehlo: '', connection: ++s.connections }
    s.open++
    s.peak = Math.max(s.peak, s.open)
    socket.once('close', () => {
      s.open--
      sockets.delete(socket)
    })
    socket.on('error', () => undefined)
    let buffer = ''
    let inData = false
    /** Recipients accepted in this transaction; -1 without an accepted MAIL. */
    let rcpts = -1
    let queue = Promise.resolve()
    const send = (text: string) => {
      if (!socket.destroyed) socket.write(text)
    }
    const refuse = (r: Reply) => {
      site.stats.refused.set(session.ehlo, (site.stats.refused.get(session.ehlo) ?? 0) + 1)
      send(format(r))
      if (r.code === 421) socket.end()
    }
    const command = async (line: string) => {
      const verb = line.slice(0, 4).toUpperCase()
      if (verb === 'EHLO' || verb === 'HELO') {
        session.ehlo = line.slice(5).trim()
        return send('250-isp.test\r\n250 8BITMIME\r\n')
      }
      if (verb === 'MAIL' || verb === 'RCPT') {
        if (verb === 'MAIL') rcpts = -1
        else if (rcpts < 0) return send('503 5.5.1 MAIL first\r\n')
        const r = site.behaviour(verb, session, line.slice(line.indexOf(':') + 1).trim())
        if (r) return refuse(r)
        rcpts++
        return send(verb === 'MAIL' ? '250 2.1.0 ok\r\n' : '250 2.1.5 ok\r\n')
      }
      if (verb === 'DATA') {
        if (rcpts < 1) return send('503 5.5.1 no valid recipients\r\n')
        inData = true
        return send('354 go ahead\r\n')
      }
      if (verb === 'QUIT') {
        send('221 2.0.0 bye\r\n')
        return void socket.end()
      }
      return send('250 2.0.0 ok\r\n')
    }
    const dataEnd = async () => {
      if (site.holdMs) await new Promise((r) => setTimeout(r, site.holdMs))
      const r = site.behaviour('DATA-END', session, '')
      if (r) return refuse(r)
      site.stats.accepted.set(session.ehlo, (site.stats.accepted.get(session.ehlo) ?? 0) + 1)
      send('250 2.0.0 queued\r\n')
    }
    socket.setEncoding('latin1')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      for (;;) {
        if (inData) {
          // the end of data line may come first: an empty message is just `.`
          const end = `\r\n${buffer}`.indexOf('\r\n.\r\n')
          if (end < 0) return
          buffer = buffer.slice(end + 3)
          inData = false
          queue = queue.then(dataEnd)
          continue
        }
        const nl = buffer.indexOf('\r\n')
        if (nl < 0) return
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 2)
        queue = queue.then(() => command(line))
      }
    })
    send('220 isp.test ESMTP\r\n')
  }

  return {
    sites,
    zone,
    ports,
    async close() {
      for (const s of sockets) s.destroy()
      await Promise.all(servers.map((srv) => new Promise((r) => srv.close(r))))
    },
  }
}
