import assert from 'node:assert/strict'
import net from 'node:net'
import { describe, it } from 'node:test'
import { createLogger, type ListenerName } from '@haraka/core'
import { waitFor } from '@haraka/testing'
import { createWireDriver } from '@haraka/wire'
import { createServerEngine, type SmtpServerEngine, type SmtpServerEvent, type SmtpServerInput } from '../src/index.ts'
import { ehloLines, options, r } from './support.ts'

const HWM = 1 << 20
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Floods pipelined commands while no reply comes; returns the bytes the engine holds once reading has stopped. */
async function flood(banner: boolean): Promise<{ buffered: number; closed: boolean; clientBacklog: number }> {
  let engine: SmtpServerEngine | undefined
  let closed = false
  const listener = await createWireDriver().listen<SmtpServerInput, SmtpServerEvent>(
    {
      options: {
        listener: { name: 'smtp' as ListenerName, protocol: 'smtp', host: '127.0.0.1', port: 0, implicitTls: false },
        tls: { mode: 'none', certStore: { name: 'none', lookup: async () => null } },
        proxy: { enabled: false, versions: [1, 2], trusted: [], headerTimeoutMs: 30_000 },
        timeouts: { idleMs: 30_000, writeStallMs: 30_000 },
        backpressure: { readHighWaterMark: HWM, writeHighWaterMark: HWM, corkPerTurn: true },
        logProtocol: false,
      },
      handler: {
        createEngine: () => {
          engine = createServerEngine(options({ earlyTalkerDelayMs: banner ? 0 : 60_000 }))
          return engine
        },
        onOpen: (conn) => {
          if (banner) conn.submit({ type: 'banner', reply: r(220, 'test.local ESMTP') })
        },
        onEvent: (ev, conn) => {
          if (ev.type === 'command' && ev.command.verb === 'EHLO')
            conn.submit({ type: 'reply', reply: r(250, ['test.local', ...ehloLines()]) })
        },
        onClose: () => {
          closed = true
        },
      },
      reusePort: false,
      backlog: 8,
    },
    createLogger({ sinks: [], level: 'info' }, { scope: 'worker:0' }),
  )
  const client = net.connect({ port: listener.info.port, host: '127.0.0.1' })
  try {
    let data = ''
    client.on('data', (d) => {
      data += d.toString('latin1')
    })
    await new Promise((resolve) => client.once('connect', resolve))
    if (banner) {
      client.write('EHLO client.test\r\nMAIL FROM:<a@b.test>\r\n')
      await waitFor(() => data.includes('250 '), 'the EHLO reply')
    }
    client.write('RCPT TO:<c@d.test>\r\n'.repeat(1 << 20))
    await waitFor(() => (engine?.buffered ?? 0) > HWM, 'the read high-water mark')
    // reading has stopped: nothing more arrives
    await tick(100)
    return { buffered: engine?.buffered ?? 0, closed, clientBacklog: client.writableLength }
  } finally {
    client.destroy()
    await listener.drain(100)
  }
}

describe('server engine over the wire driver', () => {
  for (const banner of [true, false]) {
    it(`stops reading pipelined commands at the read high-water mark ${banner ? 'behind a pending MAIL reply' : 'before the banner'} (GHSA-5qcg-jg6h-833g)`, async () => {
      const { buffered, closed, clientBacklog } = await flood(banner)
      assert.equal(closed, false)
      assert.ok(buffered > HWM && buffered <= HWM + (1 << 16), `${buffered} bytes buffered`)
      assert.ok(clientBacklog > 0, 'the server stopped reading')
    })
  }
})
