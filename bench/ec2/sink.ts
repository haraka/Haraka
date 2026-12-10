import http from 'node:http'
import type net from 'node:net'
import { parseArgs } from 'node:util'
import { startSink } from '../../conformance/outbound/sink.ts'
import type { Writer } from '../../tools/lib/process.ts'

export interface SinkStats {
  /** messages received since the last reset */
  readonly count: number
  /** epoch ms of the last reset, the first and the last message since it (null before one arrives) */
  readonly reset: number
  readonly first: number | null
  readonly last: number | null
  readonly connections: number
}

export interface CountingSink {
  readonly port: number
  readonly controlPort: number
  stats(): SinkStats
  close(): Promise<void>
}

/**
 * The relays' destination for bench/ec2/compare.sh: the v4-engine SMTP sink (PIPELINING, no STARTTLS, no DSN), which
 * counts and drops messages, and a control port: `GET /` answers the stats as JSON, `POST /reset` zeroes them.
 */
export async function startCountingSink(o: { host: string; port: number; controlPort: number }): Promise<CountingSink> {
  const sink = await startSink({ host: o.host, port: o.port, dsn: false })
  let count = 0
  let reset = Date.now()
  let first: number | null = null
  let last: number | null = null
  sink.messages.push = (...m) => {
    const now = Date.now()
    count += m.length
    first ??= now
    last = now
    return count
  }
  const stats = (): SinkStats => ({ count, reset, first, last, connections: sink.connections() })
  const control = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/reset') {
      count = 0
      reset = Date.now()
      first = null
      last = null
    } else if (req.method !== 'GET') {
      res.writeHead(405).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(stats()))
  })
  await new Promise<void>((resolve) => control.listen(o.controlPort, o.host, resolve))
  return {
    port: sink.port,
    controlPort: (control.address() as net.AddressInfo).port,
    stats,
    close: async () => {
      await new Promise((r) => control.close(r))
      await sink.close()
    },
  }
}

/** `node bench/ec2/sink.ts [--host 0.0.0.0] [--port 2600] [--control-port 2601]`: prints a ready line, runs until killed. */
export async function main(argv: string[], out: Writer = process.stdout): Promise<CountingSink> {
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: 'string', default: '0.0.0.0' },
      port: { type: 'string', default: '2600' },
      'control-port': { type: 'string', default: '2601' },
    },
  })
  const sink = await startCountingSink({
    host: values.host,
    port: Number(values.port),
    controlPort: Number(values['control-port']),
  })
  out.write(`${JSON.stringify({ ready: true, port: sink.port, controlPort: sink.controlPort })}\n`)
  return sink
}

if (import.meta.main) await main(process.argv.slice(2))
