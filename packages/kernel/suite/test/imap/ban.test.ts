import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createBanService, createMemoryKv } from 'haraka/ban'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { textLogger } from '../../../../../conformance/smtp/log.ts'
import { startImap } from './support/fixtures.ts'

describe('imap and the ban service', () => {
  it('refuses a banned address at connect and greets the others', async (t) => {
    const ban = createBanService({
      kv: createMemoryKv(),
      // the default allowlist holds loopback, where the test client connects from
      config: { main: { allowlist: [] } },
      log: textLogger(() => {}, { scope: 'boot' }),
    })
    const server = await startImap({ ban })
    t.after(() => server.close())
    const ok = new RawImap(server.port)
    assert.match(await ok.greeting, /^\* OK/)
    ok.close()
    await ban.ban('127.0.0.1', 60_000, 'test')
    const c = new RawImap(server.port)
    assert.equal(await c.greeting, '* BYE [UNAVAILABLE] Too many failures; try again later')
    await c.closed
    assert.ok(server.lines.some((l) => /refused banned 127\.0\.0\.1: test/.test(l)))
  })
})
