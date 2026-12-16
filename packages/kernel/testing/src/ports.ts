import { once } from 'node:events'
import net from 'node:net'
import { listenTcp } from 'haraka/wire'

let anchor: Promise<number> | undefined

function listenAnchor(): Promise<number> {
  const server = net.createServer((held) => held.unref())
  server.unref()
  return listenTcp(server, { host: '127.0.0.1', port: 0 }, { reusePort: false })
}

/**
 * Below the ephemeral ranges (Linux 32768-60999, macOS 49152-65535): no bind(0) or connect on the host is handed one.
 * macOS lets another process listen on the port of a held connection, so a port from the ephemeral range could be
 * taken by a test that releases a bind(0) port and binds it again.
 */
const LOW_PORT = 20_000
const HIGH_PORT = 32_767

const refused = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    socket.once('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'ECONNREFUSED'))
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
  })

/**
 * A loopback port that refuses connections for the rest of the process. It is the local end of a held connection: the
 * kernel answers a connect to it with RST (no socket listens there), and bind(0) never hands it out.
 * A released port is unsafe: a test in a parallel process can listen on it before the connect.
 */
export async function closedPort(): Promise<number> {
  anchor ??= listenAnchor()
  const port = await anchor
  for (;;) {
    const localPort = LOW_PORT + Math.floor(Math.random() * (HIGH_PORT - LOW_PORT + 1))
    const holder = net.connect({ port, host: '127.0.0.1', localAddress: '127.0.0.1', localPort })
    const connected = await once(holder, 'connect').then(
      () => true,
      () => false,
    )
    // a port in use here, or one a service listens on for every address, which macOS lets the holder bind too
    if (connected && (await refused(localPort))) {
      holder.unref()
      return localPort
    }
    holder.destroy()
  }
}
