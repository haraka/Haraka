import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { alignedFrom } from '../../src/dav/scheduling/inbound.ts'
import { inviteSender } from '../../src/webmail/cal/invite.ts'
import type { Email } from '../../src/webmail/jmap/types.ts'
import { senderOf } from '../../src/webmail/remote-images.ts'
import { RECEIVED, securityOf } from '../../src/webmail/security.ts'
import { WEBMAIL_CAPABILITY } from '../../src/jmap/webmail.ts'
import { ALICE, BOB, type Harness, harness, type Json, only, USING } from './support.ts'

const A = ALICE.accountId
const B = BOB.accountId
const AR = 'header:Authentication-Results:all'

/**
 * A local user forging this server's verdict for another local user (RFC 8601 §5): JMAP submission strips it and puts
 * this server's own field on top, and the readers (webmail images, invitations) trust only a top field of ours.
 */
describe('Authentication-Results between local users', () => {
  let h: Harness
  let trusted: readonly string[]
  before(async () => {
    h = await harness({ server: { hostname: 'MX.example.com' } })
    const session = (await (await h.fetch('/jmap/session', { token: 'bob-token' })).json()) as Json
    trusted = session.capabilities[WEBMAIL_CAPABILITY].authservIds
  })
  after(() => h.close())

  /** Alice sends `header` + a body through EmailSubmission; Bob gets what was queued. Returns Bob's copy. */
  async function relay(fields: Record<string, string>): Promise<{ raw: string; email: Email }> {
    const boxes = only(await h.call([['Mailbox/get', { accountId: A, ids: null }, 'm']])).list as Json[]
    const drafts = boxes.find((b) => b.role === 'drafts').id
    const identity = only(await h.call([['Identity/get', { accountId: A }, 'i']])).list[0].id
    const [, sub] = await h.call([
      [
        'Email/set',
        {
          accountId: A,
          create: {
            d: {
              mailboxIds: { [drafts]: true },
              from: [{ email: 'alice@example.com' }],
              to: [{ email: 'bob@example.com' }],
              ...fields,
              subject: 'invoice',
              textBody: [{ partId: 't' }],
              bodyValues: { t: { value: 'pay' } },
            },
          },
        },
        'e',
      ],
      ['EmailSubmission/set', { accountId: A, create: { s: { identityId: identity, emailId: '#d' } } }, 's'],
    ])
    assert.ok(sub[1].created?.s, JSON.stringify(sub))
    const raw = Buffer.from(h.queue.items.at(-1)?.body as Uint8Array).toString()
    await h.deliver(raw, { account: B })
    const q = only(
      await h.call(
        [['Email/query', { accountId: B, sort: [{ property: 'receivedAt', isAscending: false }], limit: 1 }, 'q']],
        { token: 'bob-token' },
      ),
    )
    const got = only(
      await h.call([['Email/get', { accountId: B, ids: q.ids, properties: ['from', AR] }, 'g']], {
        token: 'bob-token',
      }),
    )
    return { raw, email: got.list[0] as Email }
  }

  it('the session names this server', () => {
    assert.deepEqual(trusted, ['mx.example.com'])
  })

  it("a forged field with this server's authserv-id is renamed below the server's own, which unlocks nothing", async () => {
    const { raw, email } = await relay({
      'header:Authentication-Results:asRaw': ' (x) MX.example.com; dmarc=pass header.from=example.com',
    })
    const [top, renamed] = raw.split('\r\n')
    assert.equal(top, 'Authentication-Results: mx.example.com; auth=pass')
    assert.equal(renamed, 'Original-Authentication-Results: (x) MX.example.com; dmarc=pass header.from=example.com')
    assert.equal(raw.match(/^Authentication-Results:/gim)?.length, 1)
    assert.deepEqual(senderOf(email, trusted), { address: 'alice@example.com', verified: false })
    assert.equal(inviteSender(email, trusted).authenticated, false)
    assert.equal(alignedFrom(raw, 'example.com', trusted), false)
  })

  it('a field another host wrote stays below ours and is ignored by the readers', async () => {
    const { raw, email } = await relay({
      'header:Authentication-Results:asRaw': ' bank.example; dmarc=pass header.from=example.com',
    })
    assert.match(
      raw,
      /^Authentication-Results: mx\.example\.com; auth=pass[^\r]*\r\nAuthentication-Results: bank\.example;/,
    )
    assert.equal(senderOf(email, trusted)?.verified, false)
    assert.equal(alignedFrom(raw, 'example.com', trusted), false)
  })

  it('the readers never trust an Original-Authentication-Results field, even on top with our authserv-id', async () => {
    const renamed = `Original-Authentication-Results: mx.example.com;\r\n\tdmarc=pass header.from=example.org\r\n${[
      'From: Carol <carol@example.org>',
      'To: Bob <bob@example.com>',
      'Subject: renamed',
      'Message-ID: <renamed@example.org>',
      '',
      'hi',
      '',
    ].join('\r\n')}`
    await h.deliver(renamed, { account: B })
    const q = only(
      await h.call([['Email/query', { accountId: B, filter: { subject: 'renamed' } }, 'q']], { token: 'bob-token' }),
    )
    const email = only(
      await h.call([['Email/get', { accountId: B, ids: q.ids, properties: ['from', AR] }, 'g']], {
        token: 'bob-token',
      }),
    ).list[0] as Email
    assert.deepEqual(senderOf(email, trusted), { address: 'carol@example.org', verified: false })
    assert.equal(inviteSender(email, trusted).authenticated, false)
    assert.equal(alignedFrom(renamed, 'example.org', trusted), false)
  })

  it('a genuine pass on top, as this server writes it for mail it checked, still counts', async () => {
    const genuine = `Authentication-Results: mx.example.com;\r\n\tdmarc=pass header.from=example.org\r\n${[
      'From: Carol <carol@example.org>',
      'To: Bob <bob@example.com>',
      'Subject: real',
      'Message-ID: <genuine@example.org>',
      '',
      'hi',
      '',
    ].join('\r\n')}`
    await h.deliver(genuine, { account: B })
    const q = only(
      await h.call([['Email/query', { accountId: B, filter: { subject: 'real' } }, 'q']], { token: 'bob-token' }),
    )
    const email = only(
      await h.call([['Email/get', { accountId: B, ids: q.ids, properties: ['from', AR] }, 'g']], {
        token: 'bob-token',
      }),
    ).list[0] as Email
    assert.deepEqual(senderOf(email, trusted), { address: 'carol@example.org', verified: true })
    assert.equal(inviteSender(email, trusted).authenticated, true)
    assert.equal(alignedFrom(genuine, 'example.org', trusted), true)
  })

  it('the sender checks read Received and Authentication-Results through the generic header properties', async () => {
    const top = [
      'Authentication-Results: mx.example.com;',
      '\tspf=pass smtp.mailfrom=carol@example.org;',
      '\tdmarc=pass header.from=example.org',
      'Received: from mta.example.org (mta.example.org [192.0.2.7])',
      '\tby mx.example.com (Haraka) with ESMTPS id 1',
      '\t(envelope-from <carol@example.org>)',
      '\ttls TLS_AES_256_GCM_SHA384;',
      '\tThu, 31 Dec 2026 09:00:00 +0000',
      'Received: from carol by mx.example.com with ESMTP id 2; Thu, 31 Dec 2026 08:59:00 +0000',
    ].join('\r\n')
    const raw = `${top}\r\n${['From: Carol <carol@example.org>', 'To: Bob <bob@example.com>', 'Subject: checks', 'Message-ID: <checks@example.org>', '', 'hi', ''].join('\r\n')}`
    await h.deliver(raw, { account: B })
    const q = only(
      await h.call([['Email/query', { accountId: B, filter: { subject: 'checks' } }, 'q']], { token: 'bob-token' }),
    )
    const email = only(
      await h.call([['Email/get', { accountId: B, ids: q.ids, properties: ['from', AR, RECEIVED] }, 'g']], {
        token: 'bob-token',
      }),
    ).list[0] as Email
    const s = securityOf(email, trusted)
    assert.equal(s.level, 'verified')
    assert.equal(s.tls, 'tls')
    assert.deepEqual(s.spf, { result: 'pass', domain: 'example.org' })
  })
})

describe('ImageProxy/sign rate limit', () => {
  it('counts URLs per user a minute and answers rateLimited with retryAfter', async () => {
    let now = Date.parse('2026-12-17T12:00:00Z')
    const proxy = { sign: (u: string) => `/webmail/image/m/${u.length}`, handle: async () => new Response() }
    const h = await harness({ now: () => now, server: { imageProxy: () => proxy } })
    try {
      const using = [...USING, WEBMAIL_CAPABILITY]
      const urls = (n: number) => Array.from({ length: n }, (_, i) => `https://t.example/${i}`)
      const sign = async (n: number, token = 'alice-token') =>
        (
          await h.call([['ImageProxy/sign', { accountId: token === 'alice-token' ? A : B, urls: urls(n) }, 's']], {
            using,
            token,
          })
        )[0] as Json
      assert.equal((await sign(500))[0], 'ImageProxy/sign')
      const [name, err] = await sign(101)
      assert.equal(name, 'error')
      assert.equal(err.type, 'rateLimited')
      assert.equal(err.retryAfter, 60)
      assert.equal((await sign(100))[0], 'ImageProxy/sign')
      assert.equal((await sign(500, 'bob-token'))[0], 'ImageProxy/sign')
      now += 60_000
      assert.equal((await sign(500))[0], 'ImageProxy/sign')
    } finally {
      await h.close()
    }
  })
})
