import fs from 'node:fs'
import path from 'node:path'
import { createLogger, jsonSink } from '@haraka/core'
import { SmtpClient, socketDialer } from '@haraka/outbound'

/**
 * Stands in for `haraka -i <dir>` and `haraka -c <dir>` in the outbound benchmark's test: `-c` delivers every file of
 * `<dir>/queue` (v3 format) to 127.0.0.1:$BENCH_SINK_PORT, then idles like a server.
 */
const [flag, dir] = process.argv.slice(2) as [string, string]
if (flag === '-i') fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
else if (process.env.FAKE_V3 === 'crash') {
  process.stderr.write('fake v3: cannot start\n')
  process.exit(3)
} else if (process.env.FAKE_V3 === 'idle') setInterval(() => undefined, 1000)
else {
  const log = createLogger({ sinks: [jsonSink(() => undefined)], level: 'emerg' }, { scope: 'worker:0' })
  const target = {
    ip: '127.0.0.1',
    port: Number(process.env.BENCH_SINK_PORT),
    servername: 'sink',
    tls: { mode: 'starttls' as const, certStore: { name: 'x', lookup: async () => null } },
    connectTimeoutMs: 5000,
  }
  const timeouts = { greetingMs: 5000, commandMs: 5000, dataEndMs: 5000 }
  const client = await SmtpClient.connect(target, { helo: 'fake.v3', mode: 'smtp', timeouts }, socketDialer, log)
  for (const file of fs.readdirSync(path.join(dir, 'queue'))) {
    const b = fs.readFileSync(path.join(dir, 'queue', file))
    const len = b.readUInt32BE(0)
    const todo = JSON.parse(b.subarray(4, 4 + len).toString()) as { rcpt_to: { user: string; host: string }[] }
    const rcpts = todo.rcpt_to.map((r) => ({ address: `${r.user}@${r.host}`, params: {} }))
    await client.transaction(
      { from: 'bench@src.test', mailParams: {}, rcpts },
      new Blob([b.subarray(4 + len)]).stream(),
    )
    await client.reset()
  }
  setInterval(() => undefined, 1000)
}
