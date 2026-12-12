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
 * A loopback port that refuses connections for the rest of the process. It is the local end of a held connection: the
 * kernel answers a connect to it with RST (no socket listens there), and bind(0) never hands it out while it is bound.
 * A released port is unsafe: a test in a parallel process can listen on it before the connect.
 */
export async function closedPort(): Promise<number> {
  anchor ??= listenAnchor()
  const holder = net.connect(await anchor, '127.0.0.1')
  await once(holder, 'connect')
  holder.unref()
  return holder.localPort as number
}
