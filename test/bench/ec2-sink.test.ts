import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { main, type SinkStats } from '../../bench/ec2/sink.ts'

/** One SMTP transaction to the sink on `port`, a command after each final reply line. */
function deliver(port: number): Promise<void> {
  const script = [
    'EHLO t',
    'MAIL FROM:<a@b.test>',
    'RCPT TO:<c@example.com>',
    'DATA',
    'Subject: x\r\n\r\nhi\r\n.',
    'QUIT',
  ]
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1')
    let buf = ''
    s.on('data', (d) => {
      buf += d
      for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        if (line[3] === '-') continue
        const next = script.shift()
        if (next === undefined) s.end()
        else s.write(`${next}\r\n`)
      }
    })
    s.on('close', () => resolve())
    s.on('error', reject)
  })
}

describe('bench/ec2 counting sink', () => {
  it('counts messages, reports them on the control port and resets', async () => {
    const lines: string[] = []
    const sink = await main(['--host', '127.0.0.1', '--port', '0', '--control-port', '0'], {
      write: (t: string) => lines.push(t),
    } as never)
    try {
      assert.deepEqual(JSON.parse(lines[0] as string), {
        ready: true,
        port: sink.port,
        controlPort: sink.controlPort,
      })
      const control = `http://127.0.0.1:${sink.controlPort}/`
      await deliver(sink.port)
      await deliver(sink.port)
      const stats = (await (await fetch(control)).json()) as SinkStats
      assert.equal(stats.count, 2)
      assert.ok((stats.first as number) <= (stats.last as number))
      assert.equal(stats.connections, 2)
      const reset = (await (await fetch(`${control}reset`, { method: 'POST' })).json()) as SinkStats
      assert.equal(reset.count, 0)
      assert.equal(reset.first, null)
      assert.equal((await fetch(control, { method: 'PUT' })).status, 405)
    } finally {
      await sink.close()
    }
  })
})
