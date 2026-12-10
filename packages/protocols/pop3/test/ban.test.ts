import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createBanService, createMemoryKv } from '@haraka/ban'
import { jsonLogger, Pop3Client, startServer } from './support/server.ts'

it('refuses a banned address at connect with -ERR [SYS/TEMP]', async (t) => {
  const ban = createBanService({
    kv: createMemoryKv(),
    // the default allowlist holds loopback, where the test client connects from
    config: { main: { allowlist: [] } },
    log: jsonLogger(() => {}, { scope: 'boot' }),
  })
  const server = await startServer({ ban })
  t.after(() => server.close())
  const ok = await Pop3Client.connect(server.port)
  assert.match(ok.greeting, /^\+OK/)
  ok.socket.destroy()
  await ban.ban('127.0.0.1', 60_000, 'test')
  const c = await Pop3Client.connect(server.port)
  assert.equal(c.greeting, '-ERR [SYS/TEMP] Too many failures; try again later\r\n')
  await c.closed
})
