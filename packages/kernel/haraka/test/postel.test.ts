import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { srsForward } from '#queue'
import { Client, memoryQueue, start } from './support.ts'

/**
 * A Resend bounce address an SRS forward rewrote: its local part is 100 octets, over RFC 5321 §4.5.3.1.1's 64, which
 * only postel mode accepts.
 */
const SRS0 =
  'SRS0=BOe8vh5X=KA=rsend.launchvideos.app=010601a26d23ceeb-05ec981f-c202-40e2-9a0d-7b42f314b3e7-000000@emailitin.com'
const ORIGINAL = '010601a26d23ceeb-05ec981f-c202-40e2-9a0d-7b42f314b3e7-000000@rsend.launchvideos.app'
const LONG = `${'l'.repeat(100)}@example.com`
const localPart = (address: string) => address.slice(0, address.lastIndexOf('@'))

describe('envelope addresses at the listener (smtp.ini [main] postel)', () => {
  it('by default MAIL FROM and RCPT TO with a 100-octet local part are accepted, local part and host intact', async () => {
    const queue = memoryQueue()
    const s = await start({}, { queue })
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO c.test')
      assert.equal(await c.send(`MAIL FROM:<${LONG}>`), `250 2.1.0 <${LONG}> OK`)
      assert.equal(await c.send(`RCPT TO:<${LONG}>`), `250 2.1.5 <${LONG}> OK`)
      await c.send('DATA')
      c.write('Subject: long\r\n\r\nb\r\n.\r\n')
      assert.match(await c.read(), /^250 /)
      c.close()
      const [item] = [...queue.items.values()]
      assert.deepEqual(
        [item?.item.mailFrom.address, item?.item.mailFrom.user, item?.item.mailFrom.host],
        [LONG, 'l'.repeat(100), 'example.com'],
      )
      assert.deepEqual(
        item?.item.rcpts.map((r) => [r.address.address, r.address.user, r.address.host]),
        [[LONG, 'l'.repeat(100), 'example.com']],
      )
    } finally {
      await s.stop()
    }
  })

  it('postel=false in smtp.ini: both are refused 501, and a malformed [IPv6:…] literal as in v3', async () => {
    const s = await start({ smtp: { main: { postel: false } } })
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO c.test')
      assert.equal(
        await c.send(`MAIL FROM:<${LONG}>`),
        `501 5.1.7 Invalid MAIL FROM address <${LONG}>: RFC-5321 local-part exceeds 64 octets`,
      )
      assert.equal(
        await c.send('MAIL FROM:<a@[IPv6:gggg::1]>'),
        '501 5.1.7 Invalid MAIL FROM address <a@[IPv6:gggg::1]>: Invalid RFC-5321 address at position 3: invalid address literal',
      )
      assert.equal(
        await c.send(`MAIL FROM:<${'l'.repeat(64)}@example.com>`),
        `250 2.1.0 <${'l'.repeat(64)}@example.com> OK`,
      )
      assert.equal(
        await c.send(`RCPT TO:<${LONG}>`),
        `501 5.1.3 Invalid RCPT TO address <${LONG}>: RFC-5321 local-part exceeds 64 octets`,
      )
      c.close()
    } finally {
      await s.stop()
    }
  })

  it('what postel leaves strict is refused 501 as before; the path is bounded at the 998-octet text line', async () => {
    const s = await start({ connection: { max: { line_length: 2000 } } })
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO c.test')
      await c.send('MAIL FROM:<a@b.test>')
      for (const path of [
        'a..b@example.com',
        'a@-bad.example.com',
        'a@bad_.example.com',
        `a@${'b'.repeat(64)}.example.com`,
        'a@[999.1.1.1]',
        `a@${'b.'.repeat(130)}com`,
      ])
        assert.match(await c.send(`RCPT TO:<${path}>`), /^501 5\.1\.3 Invalid RCPT TO address /, path)
      // RFC 5321 §4.1.3: postel mode takes any [IPv6:…] tag; the relay rules still decide
      assert.equal(await c.send('RCPT TO:<a@[IPv6:gggg::1]>'), '550 5.7.1 I cannot deliver mail for <a@[IPv6:gggg::1]>')
      await c.send('RSET')
      assert.equal(await c.send('MAIL FROM:<a@[IPv6:gggg::1]>'), '250 2.1.0 <a@[IPv6:gggg::1]> OK')
      await c.send('RSET')
      // RFC 5321 §4.5.3.1.6: the path is at most 998 octets, the brackets included; 990 here make 999
      assert.equal(
        await c.send(`MAIL FROM:<${'l'.repeat(990)}@a.test>`),
        `501 5.1.7 Invalid MAIL FROM address <${'l'.repeat(990)}@a.test>: RFC-5321 path exceeds 998 octets (999 given)`,
      )
      assert.equal(await c.send(`MAIL FROM:<${'l'.repeat(989)}@a.test>`), `250 2.1.0 <${'l'.repeat(989)}@a.test> OK`)
      c.close()
    } finally {
      await s.stop()
    }
  })
})

describe('a bounce to this server’s own SRS sender', () => {
  it('with a local part over 64 octets is accepted at RCPT TO and goes back to the original sender', async () => {
    const srs = { secret: 'postel-srs-secret', domain: 'mx.test' }
    const queue = memoryQueue()
    const s = await start({ deliver: { srs: { secret: srs.secret } } }, { queue })
    try {
      // the report's address as this server's secret signs it: SRS0=<hash>=<day>=<host>=<local>@<me>
      const rewritten = srsForward(ORIGINAL, srs)
      assert.equal(localPart(rewritten).length, 96)
      // a second hop: the sender this server forwarded was an SRS address itself (SRS1=<hash>=<host>=<…>@<me>)
      const again = srsForward(SRS0, srs)
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO bounce.test')
      await c.send('MAIL FROM:<>')
      assert.equal(await c.send(`RCPT TO:<${rewritten}>`), `250 2.1.5 <${rewritten}> OK`)
      assert.equal(await c.send(`RCPT TO:<${again}>`), `250 2.1.5 <${again}> OK`)
      // the report's address itself: its domain is the live install's, so here it is parsed and left to the relay rules
      assert.equal(await c.send(`RCPT TO:<${SRS0}>`), `550 5.7.1 I cannot deliver mail for <${SRS0}>`)
      await c.send('DATA')
      c.write('Subject: bounce\r\n\r\nb\r\n.\r\n')
      assert.match(await c.read(), /^250 /)
      c.close()
      const rcpts = [...queue.items.values()].flatMap((x) => x.item.rcpts.map((r) => r.address.address))
      assert.deepEqual(rcpts.sort(), [ORIGINAL, SRS0].sort())
    } finally {
      await s.stop()
    }
  })
})
