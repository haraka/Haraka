import net from 'node:net'
import { listenTcp } from '@haraka/wire'

/**
 * A loopback port nothing listens on: bound by the OS, then released. Use it for "connection refused" cases; a fixed
 * port (1, or one in the ephemeral range) may be bound by another test or allowed to bind on the host.
 */
export async function closedPort(): Promise<number> {
  const server = net.createServer()
  const port = await listenTcp(server, { host: '127.0.0.1', port: 0 }, { reusePort: false })
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}
