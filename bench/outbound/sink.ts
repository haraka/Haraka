import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { startSink } from '../../conformance/outbound/sink.ts'

/**
 * The benchmark's receiving MTA in its own process, so its CPU is not charged to the sender: v4 engine, PIPELINING. It
 * also takes event export webhooks (`hookPort`), answering 204.
 */
export async function main(): Promise<void> {
  const sink = await startSink({ dsn: false })
  let received = 0
  sink.messages.push = (...m) => {
    received += m.length
    return received
  }
  const hook = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => res.writeHead(204).end())
  })
  await new Promise<void>((resolve) => hook.listen(0, '127.0.0.1', resolve))
  process.on('message', (m: { cmd?: string }) => {
    if (m.cmd === 'count') process.send?.({ count: received, connections: sink.connections() })
    if (m.cmd === 'stop')
      void Promise.all([sink.close(), new Promise((r) => hook.close(r))]).then(() => process.exit(0))
  })
  process.send?.({ ready: true, port: sink.port, hookPort: (hook.address() as AddressInfo).port })
}

if (import.meta.main) await main()
