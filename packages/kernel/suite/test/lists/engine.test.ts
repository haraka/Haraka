import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { PrincipalId } from 'haraka/core'
import type { ListSettings } from '../../src/lists/settings.ts'
import { listMac } from '../../src/lists/tokens.ts'
import { authenticated, dkimPass, LIST, mail, OWNER, POST, type Received, setup } from './support.ts'

const mac = (...p: string[]) => listMac('test-secret', ...p)
const DAY = 86_400_000
const closers: (() => Promise<void>)[] = []
after(async () => {
  for (const c of closers) await c()
})
const open = async (...a: Parameters<typeof setup>) => {
  const s = await setup(...a)
  closers.push(s.close)
  return s
}

describe('list posts', () => {
  it('sends a member post to each member with its own bounce address and RFC 2369/2919/8058 headers', async () => {
    const s = await open({ subjectPrefix: '[team]', archive: true })
    const out = await s.deliver(POST)
    assert.deepEqual(out, { outcome: 'forwarded', queueIds: ['S1', 'S2'] })
    assert.deepEqual(
      s.sent.map((m) => [m.to, m.mailFrom]),
      [
        ['alice@example.com', `team+bounces-${mac('bounce', LIST.id, 'alice@example.com')}@example.com`],
        ['bob@remote.test', `team+bounces-${mac('bounce', LIST.id, 'bob@remote.test')}@example.com`],
      ],
    )
    const bob = s.text(s.sent[1] as never)
    const t = mac('unsubscribe', LIST.id, 'bob@remote.test')
    assert.match(
      bob,
      new RegExp(
        `^List-Unsubscribe: <https://mail\\.example\\.com/lists/unsubscribe\\?l=p-team&a=bob%40remote\\.test&t=${t}>,\r\n <mailto:team\\+unsubscribe-${t}@example\\.com>\r\n`,
      ),
    )
    assert.match(bob, /\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n/)
    assert.match(bob, /\r\nList-Id: Team <team\.example\.com>\r\n/)
    assert.match(bob, /\r\nList-Post: <mailto:team@example\.com>\r\n/)
    assert.match(bob, /\r\nList-Help: <mailto:team\+help@example\.com\?subject=help>\r\n/)
    assert.match(
      bob,
      /\r\nList-Subscribe: <mailto:team\+subscribe@example\.com\?subject=subscribe>,\r\n <https:\/\/mail\.example\.com\/lists\/subscribe\?l=team%40example\.com>\r\n/,
    )
    assert.match(bob, /\r\nList-Archive: <https:\/\/mail\.example\.com\/webmail\/>\r\n/)
    assert.match(bob, /\r\nPrecedence: list\r\n/)
    assert.match(bob, /\r\nSubject: \[team\] Plans\r\n/)
    assert.match(bob, /\r\nReply-To: <team@example\.com>\r\n/)
    // a member of the list's own domain is never rewritten
    assert.match(bob, /\r\nFrom: Alice <alice@example\.com>\r\n/)
    assert.ok(bob.endsWith('\r\n\r\nHello list.\r\n'))
    assert.deepEqual(
      s.archived.map((a) => a.list),
      [LIST.id],
    )
    assert.match(s.archived[0]?.text as string, /^List-Id: Team <team\.example\.com>\r\n/m)
    assert.doesNotMatch(s.archived[0]?.text as string, /List-Unsubscribe/)
  })

  it('still sends a post the archive failed to store, and logs it', async () => {
    const s = await open(
      { archive: true },
      {
        archive: {
          append: async () => {
            throw new Error('disk full')
          },
        },
      },
    )
    assert.equal((await s.deliver(POST)).outcome, 'forwarded')
    assert.equal(s.sent.length, 2)
    assert.ok(s.lines.some((l) => l.includes('team@example.com: post not archived: disk full')))
  })

  it('archives nothing while the archive is off', async () => {
    const s = await open()
    await s.deliver(POST)
    assert.deepEqual(s.archived, [])
  })

  it('links a web archive with List-Archive and the post with Archived-At (RFC 5064)', async () => {
    for (const archiveAccess of ['public', 'members'] as const) {
      const s = await open({ archive: true, archiveAccess })
      await s.deliver(mail({ From: 'alice@example.com', Subject: 'x', 'Message-ID': '<a/1+b@example.com>' }))
      for (const m of s.sent) {
        const t = s.text(m)
        assert.match(t, /\r\nList-Archive: <https:\/\/mail\.example\.com\/lists\/team@example\.com\/archive\/>\r\n/)
        assert.match(
          t,
          /\r\nArchived-At: <https:\/\/mail\.example\.com\/lists\/team@example\.com\/archive\/msg\/a%2F1%2Bb@example\.com>\r\n/,
        )
      }
    }
  })

  it('keeps an X-No-Archive post out of the archive, and gives a post without Message-ID one', async () => {
    const s = await open({ archive: true, archiveAccess: 'public' })
    await s.deliver(mail({ From: 'alice@example.com', Subject: 'x', 'X-No-Archive': 'Yes' }))
    assert.equal(s.archived.length, 0)
    assert.doesNotMatch(s.text(s.sent[0] as never), /Archived-At/)
    assert.match(s.text(s.sent[0] as never), /\r\nList-Archive: /)
    s.sent.length = 0
    await s.deliver(mail({ From: 'alice@example.com', Subject: 'x' }))
    const id = /\r\nMessage-ID: <([0-9a-f]{24}@example\.com)>\r\n/.exec(s.text(s.sent[0] as never))?.[1]
    for (const m of [...s.sent.map(s.text), s.archived[0]?.text as string])
      assert.match(m, new RegExp(`\r\nArchived-At: <[^>]+/msg/${id}>\r\n`))
  })

  it('keeps one Subject prefix on replies and leaves Reply-To to the author when asked', async () => {
    const s = await open({ subjectPrefix: '[team]', replyTo: 'sender' })
    await s.deliver(mail({ From: 'alice@example.com', Subject: 'Re: [team] Plans', 'Reply-To': 'a2@example.com' }))
    const t = s.text(s.sent[0] as never)
    assert.match(t, /\r\nSubject: Re: \[team\] Plans\r\n/)
    assert.match(t, /\r\nReply-To: a2@example\.com\r\n/)
  })

  it('rewrites From to the list when the author domain publishes p=reject, or its policy cannot be read', async () => {
    const s = await open({ post: 'anyone' })
    await s.deliver(mail({ From: '"Zoë B" <zoe@strict.test>', Subject: 'x' }), null, 'zoe@strict.test')
    const t = s.text(s.sent[0] as never)
    assert.match(t, /\r\nFrom: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <team@example\.com>\r\n/)
    assert.equal(
      Buffer.from(/From: =\?UTF-8\?B\?([^?]+)/.exec(t)?.[1] as string, 'base64').toString(),
      'Zoë B via Team',
    )
    assert.match(t, /\r\nX-Original-From: "Zoë B" <zoe@strict\.test>\r\n/)
    assert.match(t, /\r\nReply-To: <team@example\.com>, "Zoë B" <zoe@strict\.test>\r\n/)

    s.sent.length = 0
    await s.deliver(mail({ From: 'ann@down.test', Subject: 'x' }), null, 'ann@down.test')
    assert.match(s.text(s.sent[0] as never), /\r\nFrom: "ann@down\.test via Team" <team@example\.com>\r\n/)

    s.sent.length = 0
    await s.deliver(mail({ From: 'ann@loose.test', Subject: 'x' }), null, 'ann@loose.test')
    assert.match(s.text(s.sent[0] as never), /\r\nFrom: ann@loose\.test\r\n/)
  })

  it('rewrites every outside author when no DMARC lookup is wired, and signs and seals each copy', async () => {
    const sealed: string[] = []
    const s = await open(
      { post: 'anyone', replyTo: 'sender' },
      {
        dmarc: undefined,
        sign: async (bytes, domain) => `DKIM-Signature: d=${domain}; len=${bytes.byteLength}\r\n`,
        seal: async ({ received }) => {
          sealed.push(await new Response(received).text())
          return async (body) => `ARC-Seal: over ${(await new Response(body).text()).length}\r\n`
        },
      },
    )
    await s.deliver(mail({ From: 'ann@loose.test', Subject: 'x' }), null, 'ann@loose.test')
    const t = s.text(s.sent[0] as never)
    assert.match(t, /^ARC-Seal: over \d+\r\nDKIM-Signature: d=example\.com; len=\d+\r\nList-Unsubscribe: /)
    assert.match(t, /\r\nReply-To: ann@loose\.test\r\n/)
    assert.equal(sealed.length, 1)
    assert.match(sealed[0] as string, /^From: ann@loose\.test\r\n/)
  })

  it('drops its own post coming back, automatic mail and bounces to the list address', async () => {
    const s = await open()
    for (const [raw, from, reason] of [
      [mail({ From: 'alice@example.com', 'X-Loop': 'team@example.com' }), 'alice@example.com', 'list loop'],
      [mail({ From: 'alice@example.com', 'List-Id': 'Team <team.example.com>' }), 'alice@example.com', 'list loop'],
      [
        mail({ From: 'alice@example.com', 'Auto-Submitted': 'auto-replied' }),
        'alice@example.com',
        'automatic message to the list',
      ],
      [mail({ From: 'alice@example.com', Precedence: 'bulk' }), 'alice@example.com', 'automatic message to the list'],
      [POST, '', 'bounce sent to the list address'],
    ] as const) {
      assert.deepEqual(await s.deliver(raw, null, from), { outcome: 'discarded', reason })
    }
    assert.equal(s.sent.length, 0)
  })

  it('refuses a post over the size limit, by its declared size or as it reads', async () => {
    const s = await open({ maxSize: 1024 })
    const big = mail({ From: 'alice@example.com' }, 'x'.repeat(2000))
    for (const size of [undefined, 10]) {
      const out = await s.deliver(big, null, 'alice@example.com', size)
      assert.equal(out.outcome, 'rejected')
      assert.match(JSON.stringify(out), /552.*5\.3\.4/)
    }
  })
})

describe('list moderation', () => {
  it('holds a non-member post, asks the moderators, and sends it on an owner reply', async () => {
    const s = await open({ moderators: ['mod@example.com'] })
    const out = await s.deliver(mail({ From: 'eve@else.test', Subject: 'Buy' }), null, 'eve@else.test')
    assert.deepEqual(out, { outcome: 'discarded', reason: 'held for moderation' })
    const [held] = await s.store.held(LIST.id)
    assert.equal(held?.sender, 'eve@else.test')
    assert.deepEqual(
      s.sent.map((m) => m.to),
      ['owner@example.com', 'mod@example.com'],
    )
    const notice = s.text(s.sent[0] as never)
    const approve = /Reply-To: <team\+(approve-[0-9a-f]+-[0-9a-f]+)@example\.com>/.exec(notice)?.[1] as string
    assert.ok(approve)
    assert.match(notice, /Auto-Submitted: auto-generated/)
    s.sent.length = 0

    // forged: right token, not a moderator; and a moderator with a wrong token
    assert.deepEqual(await s.deliver(mail({ From: 'eve@else.test' }), approve, 'eve@else.test'), {
      outcome: 'discarded',
      reason: 'not a moderator',
    })
    assert.equal(
      (await s.deliver(mail({ From: 'mod@example.com' }), `approve-${held?.id}-${'0'.repeat(20)}`, 'mod@example.com'))
        .outcome,
      'discarded',
    )
    assert.equal(s.sent.length, 0)

    await s.deliver(mail({ From: 'Mod <mod@example.com>', Subject: 'Re: held' }), approve, 'mod@example.com')
    assert.deepEqual(
      s.sent.map((m) => m.to),
      ['alice@example.com', 'bob@remote.test'],
    )
    assert.match(s.text(s.sent[0] as never), /\r\nSubject: Buy\r\n/)
    assert.deepEqual(await s.store.held(LIST.id), [])
    // approved twice: nothing more
    assert.equal(await s.engine.approve(LIST.id, held?.id as string), false)
  })

  it('a moderated list holds members too; owners post; reject by mail drops the post', async () => {
    const s = await open({ post: 'moderated' })
    assert.equal((await s.deliver(POST)).reason, 'held for moderation')
    const id = (await s.store.held(LIST.id))[0]?.id as string
    s.sent.length = 0
    assert.equal((await s.deliver(mail({ From: 'owner@example.com' }), null, 'owner@example.com')).outcome, 'forwarded')
    s.sent.length = 0
    await s.deliver(
      mail({ From: 'owner@example.com' }),
      `reject-${id}-${mac('moderate', LIST.id, id)}`,
      'owner@example.com',
    )
    assert.deepEqual(await s.store.held(LIST.id), [])
    assert.equal(s.sent.length, 0)
  })

  it("a member From counts only when this delivery's SPF or DKIM pass aligns with it", async () => {
    const s = await open()
    const held = async (...a: Parameters<typeof s.deliver>) => (await s.deliver(...a)).reason === 'held for moderation'
    // SPF passed for else.test only: the From is a member's, but nothing vouches for it
    assert.equal(await held(POST, null, 'eve@else.test'), true)
    assert.equal(await held(POST, null, 'alice@example.com', undefined, '192.0.2.1', { notes: {} }), true)
    assert.equal(await held(POST, null, 'eve@else.test', undefined, '192.0.2.1', dkimPass('else.test')), true)
    // relaxed alignment: the same Organizational Domain
    assert.equal(await held(POST, null, 'alice@bounces.example.com'), false)
    assert.equal(await held(POST, null, 'eve@esp.test', undefined, '192.0.2.1', dkimPass('mail.example.com')), false)
    assert.deepEqual(
      (await s.store.held(LIST.id)).map((h) => h.sender),
      ['alice@example.com', 'alice@example.com', 'alice@example.com'],
    )
  })

  it('trusts the topmost Authentication-Results of the MTA in front, only for what it relays', async () => {
    const s = await open({}, { trustedAuthservId: 'mx.example.com', ownAuthservId: 'Lists.Local.Test' })
    // LMTP-in (and a relaying client) checks nothing itself
    const lmtp: Received = { notes: { sender_auth: { verified: true, by: 'relay', spf: null } } }
    const smtp: Received = { notes: { sender_auth: { verified: false, by: null, spf: 'none', dkim: [] } } }
    const results = (...fields: string[]) =>
      `${fields.map((f) => `Authentication-Results: ${f}\r\n`).join('')}${mail({ From: 'Alice <alice@example.com>' })}`
    const pass = 'mx.example.com; dkim=pass header.d=example.com header.s=s1; spf=softfail smtp.mailfrom=esp.test'
    const outcome = async (raw: string, received: Received) =>
      (await s.deliver(raw, null, 'bounces@esp.test', undefined, '192.0.2.1', received)).reason ?? 'forwarded'
    assert.equal(await outcome(results(pass), lmtp), 'forwarded')
    assert.equal(
      await outcome(results('MX.Example.COM (v1); spf=pass smtp.mailfrom=alice@example.com'), lmtp),
      'forwarded',
    )
    // an SMTP client could have written the field itself
    assert.equal(await outcome(results(pass), smtp), 'held for moderation')
    // only the topmost field of the trusted MTA counts: a lower one is whatever the sender wrote
    assert.equal(
      await outcome(results('mx.example.com; dkim=fail header.d=example.com', pass), lmtp),
      'held for moderation',
    )
    // above the front MTA's field there may be only this server's own (RFC 8601 §5)
    assert.equal(await outcome(results('lists.local.test; none', pass), lmtp), 'forwarded')
    assert.equal(
      await outcome(results('other.example; dkim=pass header.d=example.com', pass), lmtp),
      'held for moderation',
    )
    assert.equal(
      await outcome(results('lists.local.test; none', 'other.example; none', pass), lmtp),
      'held for moderation',
    )
    // a field renamed as forged is not read
    assert.equal(
      await outcome(
        `Original-Authentication-Results: ${pass}\r\n${results('mx.example.com; dkim=fail header.d=example.com')}`,
        lmtp,
      ),
      'held for moderation',
    )
    assert.equal(await outcome(results('mx.example.com; dkim=pass header.d=else.test'), lmtp), 'held for moderation')
    assert.equal(await outcome(POST, lmtp), 'held for moderation')
    assert.equal(await outcome(results('mx.example.com; dmarc=pass header.from=example.com'), lmtp), 'forwarded')
    assert.equal(await outcome(results('mx.example.com; spf=pass smtp.mailfrom=example.com'), lmtp), 'forwarded')
    assert.equal(await outcome(results('mx.example.com; spf=pass; dkim=pass'), lmtp), 'held for moderation')
    // this server checked the sender itself: its own results decide
    const checked: Received = { notes: { sender_auth: { verified: true, by: 'relay', spf: 'fail', dkim: [] } } }
    assert.equal(await outcome(results(pass), checked), 'held for moderation')
    const signed: Received = { notes: { sender_auth: { verified: true, by: 'relay', spf: null, dkim: ['esp.test'] } } }
    assert.equal(await outcome(results(pass), signed), 'held for moderation')
    assert.equal(await outcome(results(pass), { notes: {} }), 'held for moderation')
    // without a trusted authserv-id the field says nothing
    const plain = await open()
    assert.equal(
      (await plain.deliver(results(pass), null, 'bounces@esp.test', undefined, '192.0.2.1', lmtp)).reason,
      'held for moderation',
    )
  })

  it("an owner's From skips moderation only when aligned or sent by the owner's own login", async () => {
    const s = await open({ post: 'moderated' })
    const owner = mail({ From: 'owner@example.com' })
    assert.equal((await s.deliver(owner, null, 'eve@else.test')).reason, 'held for moderation')
    const asAlice = authenticated('p-alice' as PrincipalId)
    assert.equal(
      (await s.deliver(owner, null, 'owner@example.com', undefined, null, asAlice)).reason,
      'held for moderation',
    )
    s.sent.length = 0
    assert.equal(
      (await s.deliver(owner, null, 'owner@example.com', undefined, null, authenticated(OWNER.id))).outcome,
      'forwarded',
    )
  })

  it('anyone may post to an open list, and a full moderation queue defers', async () => {
    const s = await open({ post: 'anyone' }, { maxHeld: 0 })
    assert.equal((await s.deliver(mail({ From: 'eve@else.test' }), null, 'eve@else.test')).outcome, 'forwarded')
    const m = await open({}, { maxHeld: 0 })
    const out = await m.deliver(mail({ From: 'eve@else.test' }), null, 'eve@else.test')
    assert.equal(out.outcome, 'deferred')
  })

  it('drops held posts and confirmation requests nobody decided in time', async () => {
    const s = await open({}, { heldTtlMs: 10 * DAY })
    await s.deliver(mail({ From: 'eve@else.test', Subject: 'old' }), null, 'eve@else.test')
    assert.equal(await s.engine.request(LIST.id, 'old@else.test', 'subscribe'), true)
    s.tick(10 * DAY)
    await s.deliver(mail({ From: 'eve@else.test', Subject: 'new' }), null, 'eve@else.test')
    assert.deepEqual(
      (await s.store.held(LIST.id)).map((h) => h.subject),
      ['new'],
    )
    s.tick(DAY)
    assert.equal(await s.engine.request(LIST.id, 'new@else.test', 'subscribe'), true)
    assert.deepEqual(
      (await s.db.all('SELECT address FROM list_confirmations')).map((r) => r.address),
      ['new@else.test'],
    )
  })

  it('approves and rejects through the engine (the admin UI)', async () => {
    const s = await open()
    await s.deliver(mail({ From: 'eve@else.test' }), null, 'eve@else.test')
    await s.deliver(mail({ From: 'eve@else.test', Subject: 'two' }), null, 'eve@else.test')
    const [a, b] = await s.store.held(LIST.id)
    s.sent.length = 0
    assert.equal(await s.engine.reject(LIST.id, a?.id as string), true)
    assert.equal(await s.engine.reject(LIST.id, a?.id as string), false)
    assert.equal(await s.engine.approve(LIST.id, b?.id as string), true)
    assert.equal(s.sent.length, 2)
  })
})

describe('list subscriptions', () => {
  it('subscribes by mail with a confirmation reply (double opt-in), once per cooldown', async () => {
    const s = await open()
    assert.deepEqual(await s.deliver(mail({ From: 'New <new@else.test>' }), 'subscribe', 'new@else.test'), {
      outcome: 'discarded',
      reason: 'subscribe requested',
    })
    assert.equal(s.sent.length, 1)
    const c = s.text(s.sent[0] as never)
    assert.equal(s.sent[0]?.to, 'new@else.test')
    assert.equal(s.sent[0]?.mailFrom, 'team+bounces@example.com')
    const token = /Reply-To: <team\+confirm-([0-9a-f]{32})@example\.com>/.exec(c)?.[1] as string
    assert.match(c, new RegExp(`https://mail\\.example\\.com/lists/confirm\\?t=${token}`))
    assert.match(c, /Auto-Submitted: auto-replied/)
    // a second request within the hour mails nothing
    await s.deliver(mail({ From: 'new@else.test' }), 'subscribe', 'new@else.test')
    assert.equal(s.sent.length, 1)

    // a confirmation for another list does nothing here; the right one subscribes
    await s.deliver(mail({ From: 'new@else.test' }), `confirm-${'f'.repeat(32)}`, 'new@else.test')
    await s.deliver(mail({ From: 'new@else.test' }), `confirm-${token}`, 'new@else.test')
    assert.deepEqual(
      (await s.store.subscribers(LIST.id)).map((r) => [r.address, r.status]),
      [['new@else.test', 'active']],
    )
    s.sent.length = 0
    await s.deliver(POST)
    assert.deepEqual(
      s.sent.map((m) => m.to),
      ['alice@example.com', 'bob@remote.test', 'new@else.test'],
    )
  })

  it('a closed list takes no subscription; members are not asked again', async () => {
    const s = await open({ subscription: 'closed' })
    await s.deliver(mail({ From: 'new@else.test' }), 'subscribe', 'new@else.test')
    const o = await open()
    await o.deliver(mail({ From: 'bob@remote.test' }), 'subscribe', 'bob@remote.test')
    assert.equal(s.sent.length + o.sent.length, 0)
  })

  it('unsubscribes by mailto with the copy token at once, without it after confirmation', async () => {
    const s = await open()
    await s.deliver(
      mail({ From: 'x@y.test' }),
      `unsubscribe-${mac('unsubscribe', LIST.id, 'bob@remote.test')}`,
      'x@y.test',
    )
    await s.deliver(mail({ From: 'alice@example.com' }), 'unsubscribe', 'alice@example.com')
    assert.equal(s.sent.length, 1)
    const token = /confirm-([0-9a-f]{32})/.exec(s.text(s.sent[0] as never))?.[1] as string
    assert.ok((await s.engine.confirm(token))?.action === 'unsubscribe')
    s.sent.length = 0
    await s.deliver(mail({ From: 'owner@example.com' }), null, 'owner@example.com')
    assert.deepEqual(
      s.sent.map((m) => m.to),
      [],
    )
    // a member who left gets no confirmation to leave again
    await s.deliver(mail({ From: 'alice@example.com' }), 'unsubscribe', 'alice@example.com')
    assert.equal(s.sent.length, 0)
  })

  it('confirmation tokens expire', async () => {
    const s = await open()
    assert.equal(await s.engine.request(LIST.id, 'New@Else.test', 'subscribe'), true)
    const token = /confirm-([0-9a-f]{32})/.exec(s.text(s.sent[0] as never))?.[1] as string
    s.tick(8 * 86_400_000)
    assert.equal(await s.engine.confirm(token), null)
    assert.equal(await s.engine.request('p-none' as PrincipalId, 'a@b.test', 'subscribe'), false)
  })

  it('one-click unsubscribe needs the token of that list and address', async () => {
    const s = await open()
    const t = mac('unsubscribe', LIST.id, 'bob@remote.test')
    assert.equal(await s.engine.unsubscribe(LIST.id, 'alice@example.com', t), false)
    assert.equal(
      await s.engine.unsubscribe(
        'p-other' as PrincipalId,
        'bob@remote.test',
        mac('unsubscribe', 'p-other', 'bob@remote.test'),
      ),
      false,
    )
    assert.equal(await s.engine.unsubscribe(LIST.id, 'Bob@Remote.test', t), true)
    assert.deepEqual(
      (await s.store.subscribers(LIST.id)).map((r) => r.status),
      ['unsubscribed'],
    )
  })

  it('answers help, forwards owner mail once, and never answers automatic mail', async () => {
    const s = await open({ description: 'The team' })
    await s.deliver(mail({ From: 'q@else.test' }), 'help', 'q@else.test')
    assert.match(s.text(s.sent[0] as never), /Team: The team/)
    s.sent.length = 0
    const out = await s.deliver(mail({ From: 'q@else.test', Subject: 'hi owner' }), 'owner', 'q@else.test')
    assert.deepEqual(out, { outcome: 'forwarded', queueIds: ['S1'] })
    assert.match(s.text(s.sent[0] as never), /^X-Loop: team\+owner@example\.com\r\nFrom: q@else\.test/)
    assert.equal((await s.deliver(s.text(s.sent[0] as never), 'owner', 'q@else.test')).reason, 'list loop')
    s.sent.length = 0
    assert.equal(
      (await s.deliver(mail({ From: 'q@else.test', 'Auto-Submitted': 'auto-replied' }), 'help', 'q@else.test')).outcome,
      'discarded',
    )
    assert.equal((await s.deliver(mail({ From: 'q@else.test' }), 'help', '')).outcome, 'discarded')
    assert.equal(
      (await s.deliver(mail({ From: 'q@else.test' }), 'subscribe', 'q@else.test', 1 << 20)).reason,
      'command message too big',
    )
    assert.equal(s.sent.length, 0)
    const none = await open({ owners: [] })
    assert.equal(
      (await none.deliver(mail({ From: 'q@else.test' }), 'owner', 'q@else.test')).reason,
      'the list has no owner',
    )
  })

  it('an unknown subaddress is a post; a post from another list goes on, a command from one does not', async () => {
    const s = await open()
    assert.equal((await s.deliver(POST, 'whatever')).outcome, 'forwarded')
    const fromList = mail({ From: 'alice@example.com', Precedence: 'list', 'List-Id': '<other.else.test>' })
    assert.equal((await s.deliver(fromList)).outcome, 'forwarded')
    assert.equal((await s.deliver(fromList, 'help')).outcome, 'discarded')
  })
})

const DSN = (action: string, status: string) =>
  mail(
    {
      From: 'MAILER-DAEMON@remote.test',
      'Content-Type': 'multipart/report; report-type=delivery-status; boundary="b"',
    },
    `--b\r\nContent-Type: text/plain\r\n\r\nfailed\r\n--b\r\nContent-Type: message/delivery-status\r\n\r\nReporting-MTA: dns; remote.test\r\n\r\nFinal-Recipient: rfc822; bob@remote.test\r\nAction: ${action}\r\nStatus: ${status}\r\n--b--`,
  )

describe('list bounces', () => {
  it('disables a member after three hard bounces in the window', async () => {
    const s = await open()
    const verp = `bounces-${mac('bounce', LIST.id, 'bob@remote.test')}`
    assert.equal((await s.deliver(DSN('delayed', '4.4.1'), verp, '')).reason, 'not a hard bounce')
    assert.equal(
      (await s.deliver(mail({ From: 'bob@remote.test', Subject: 'Out of office' }), verp, '')).reason,
      'not a hard bounce',
    )
    assert.equal(
      (await s.deliver(DSN('failed', '5.1.1'), `bounces-${'0'.repeat(20)}`, '')).reason,
      'bounce for no member',
    )
    assert.equal((await s.deliver(DSN('failed', '5.1.1'), 'bounces', '')).reason, 'bounce of a list notice')
    await s.deliver(DSN('failed', '5.1.1'), verp, '')
    s.tick(31 * 86_400_000)
    // the window passed: the count starts over
    await s.deliver(DSN('failed', '5.1.1'), verp, '')
    await s.deliver(DSN('failed', '5.1.1'), verp, '')
    assert.deepEqual(
      (await s.store.subscribers(LIST.id)).map((r) => [r.status, r.bounces]),
      [['active', 2]],
    )
    await s.deliver(DSN('failed', '5.2.2'), verp, '')
    assert.deepEqual(
      (await s.store.subscribers(LIST.id)).map((r) => [r.status, r.bounces]),
      [['disabled', 3]],
    )
    assert.ok(s.lines.some((l) => /bob@remote\.test disabled after 3 hard bounces/.test(l)))
    await s.deliver(POST)
    assert.deepEqual(
      s.sent.map((m) => m.to),
      ['alice@example.com'],
    )
    // a disabled member's late bounce keeps it disabled
    assert.equal((await s.deliver(DSN('failed', '5.1.1'), verp, '')).reason, 'bounce for no member')
  })
})

describe('list bounce addresses', () => {
  it("names the list's tenant and the member of a VERP address its copies carried, and no one for any other", async () => {
    const members = ['alice@example.com', 'bob@remote.test']
    const s = await open(
      {},
      {
        directory: {
          principal: async () => LIST,
          async resolveAddress(address) {
            const [local = '', domain] = address.split('@')
            const [name, ...detail] = local.split('+')
            return name === 'team' && domain === 'example.com'
              ? { type: 'list', list: LIST, members, detail: detail.join('+') || null }
              : { type: 'unknown' }
          },
        },
      },
    )
    const verp = `team+bounces-${mac('bounce', LIST.id, 'bob@remote.test')}@example.com`
    assert.deepEqual(await s.engine.bounceTarget(verp), { tenant: null, address: 'bob@remote.test' })
    for (const other of [
      `team+bounces-${'0'.repeat(20)}@example.com`,
      `team+unsubscribe-${mac('unsubscribe', LIST.id, 'bob@remote.test')}@example.com`,
      'team@example.com',
      verp.replace('@example.com', '@else.test'),
    ])
      assert.equal(await s.engine.bounceTarget(other), null, other)
  })
})

describe('list engine seams', () => {
  it('tells members, subscribers, owners and moderators from others (members-only archives)', async () => {
    const s = await open({ moderators: ['mod@example.com'] })
    await s.store.setStatus(LIST.id, 'sub@remote.test', 'active')
    await s.store.setStatus(LIST.id, 'alice@example.com', 'unsubscribed')
    for (const a of ['Bob@remote.test', 'sub@remote.test', 'owner@example.com', 'mod@example.com'])
      assert.equal(await s.engine.member(LIST.id, ['x@else.test', a]), true, a)
    for (const a of ['alice@example.com', 'x@else.test']) assert.equal(await s.engine.member(LIST.id, [a]), false, a)
    assert.equal(await s.engine.member('p-other' as PrincipalId, ['owner@example.com']), false)
  })

  it('knows its lists, and drops mail for one that stopped being a mailing list', async () => {
    const s = await open()
    assert.equal(await s.engine.has(LIST.id), true)
    assert.equal(await s.engine.has('p-other' as PrincipalId), false)
    await s.deliver(mail({ From: 'eve@else.test' }), null, 'eve@else.test')
    const id = (await s.store.held(LIST.id))[0]?.id as string
    await s.store.putSettings({ ...((await s.store.settings(LIST.id)) as ListSettings), list: LIST.id })
    await s.db.run('DELETE FROM list_settings')
    assert.deepEqual(await s.deliver(POST), { outcome: 'discarded', reason: 'not a mailing list' })
    assert.equal(await s.engine.request(LIST.id, 'a@b.test', 'subscribe'), false)
    assert.equal(
      await s.engine.unsubscribe(LIST.id, 'bob@remote.test', mac('unsubscribe', LIST.id, 'bob@remote.test')),
      false,
    )
    // a held post of a list gone from the directory stays held
    await s.store.putSettings({ ...((await s.store.lists())[0] as ListSettings), list: 'p-gone' as PrincipalId })
    await s.db.run("UPDATE list_held SET list = 'p-gone'")
    await assert.rejects(s.engine.approve('p-gone' as PrincipalId, id), /not in the directory/)
  })
})

describe('list request limits by mail', () => {
  it('ignores and logs +subscribe floods from one client, whatever the senders', async () => {
    const s = await open({}, {}, { perIp: 2, perAddress: 0, global: 0 })
    for (const n of [1, 2, 3, 4]) {
      const from = `v${n}@victim.test`
      const out = await s.deliver(mail({ From: from }), 'subscribe', from, undefined, '203.0.113.7')
      assert.equal(out.reason, n > 2 ? 'request limit' : 'subscribe requested')
    }
    assert.equal(s.sent.length, 2)
    assert.equal(s.lines.filter((l) => l.includes('more than 2 requests from 203.0.113.7')).length, 1)
    await s.deliver(mail({ From: 'v5@victim.test' }), 'unsubscribe', 'v5@victim.test', undefined, '203.0.113.7')
    await s.deliver(mail({ From: 'q@victim.test' }), 'help', 'q@victim.test', undefined, '203.0.113.7')
    assert.equal(s.sent.length, 2, '+unsubscribe and +help replies count too')
    await s.deliver(mail({ From: 'v6@victim.test' }), 'subscribe', 'v6@victim.test', undefined, '198.51.100.1')
    assert.equal(s.sent.length, 3)
  })

  it('bounds the replies to one sender, and all senders together', async () => {
    const s = await open({}, {}, { perIp: 0, perAddress: 1, global: 3 })
    const ask = (from: string, verb = 'subscribe', ip: string | null = '192.0.2.1') =>
      s.deliver(mail({ From: from }), verb, from, undefined, ip)
    assert.equal((await ask('v@victim.test')).reason, 'subscribe requested')
    assert.equal((await ask('V@victim.test', 'help', null)).reason, 'request limit')
    assert.equal((await ask('w@victim.test', 'help')).reason, 'help sent')
    assert.equal((await ask('x@victim.test')).reason, 'subscribe requested')
    assert.equal((await ask('y@victim.test')).reason, 'request limit')
    assert.equal(s.sent.length, 3)
  })

  it('counts a held post against the limits, as it mails the moderators', async () => {
    const s = await open({}, {}, { perIp: 1, perAddress: 0, global: 0 })
    const stranger = (n: number) => s.deliver(mail({ From: `eve${n}@else.test` }), null, `eve${n}@else.test`)
    assert.equal((await stranger(1)).reason, 'held for moderation')
    assert.equal((await stranger(2)).reason, 'request limit')
    assert.equal((await s.store.held(LIST.id)).length, 1)
    assert.equal(s.sent.length, 1)
  })

  it('counts held posts apart from the confirmation requests', async () => {
    const s = await open({}, {}, { perIp: 1, perAddress: 0, global: 0 })
    const ip = '203.0.113.9'
    const stranger = (n: number) =>
      s.deliver(mail({ From: `eve${n}@else.test` }), null, `eve${n}@else.test`, undefined, ip)
    const subscribe = (n: number) =>
      s.deliver(mail({ From: `v${n}@victim.test` }), 'subscribe', `v${n}@victim.test`, undefined, ip)
    assert.equal((await subscribe(1)).reason, 'subscribe requested')
    assert.equal((await stranger(1)).reason, 'held for moderation', 'a request did not use the held post budget')
    assert.equal((await subscribe(2)).reason, 'request limit', 'a held post did not widen the request budget')
    assert.equal((await stranger(2)).reason, 'request limit')
  })

  it('does not count the held posts of a login or a vouched member against the limits', async () => {
    const s = await open({ post: 'moderated' }, {}, { perIp: 1, perAddress: 1, global: 1 })
    const asOwner = authenticated(OWNER.id)
    const twice = async (from: string, received?: Received) => {
      for (const n of [1, 2]) {
        const out = await s.deliver(mail({ From: from }), null, from, undefined, undefined, received)
        assert.equal(out.reason, 'held for moderation', `${from} post ${n}`)
      }
    }
    await twice('writer@else.test', asOwner)
    await twice('alice@example.com')
    assert.equal((await s.store.held(LIST.id)).length, 4)
  })

  it('needs no budget for mail that is not answered: tokens, owner mail, posts', async () => {
    const s = await open({}, {}, { perIp: 1, perAddress: 1, global: 1 })
    await s.deliver(mail({ From: 'x@y.test' }), `unsubscribe-${mac('unsubscribe', LIST.id, 'bob@remote.test')}`)
    await s.deliver(mail({ From: 'q@else.test' }), 'owner', 'q@else.test')
    await s.deliver(POST)
    assert.equal((await s.deliver(mail({ From: 'q@else.test' }), 'help', 'q@else.test')).reason, 'help sent')
  })
})
