import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, PrincipalId } from '#core'
import { directoryServiceRef, type MaskedEmail, type MaskedEmailStore, saslServiceRef } from 'haraka-suite/auth'
import { memoryDirectory } from '../../suite/test/deliver/support/directory.ts'
import { memoryQueue } from '../../suite/test/deliver/support/memory-queue.ts'
import { fixtureSasl } from '../../suite/test/imap/support/fixtures.ts'
import { type MailServer, startMailServer } from './sharing-mail.ts'
import { Client, type Started, start } from './support.ts'

const ALICE = 'alice@t1.example'
const BOB = 'bob@t1.example'
const CAROL = 'carol@t1.example'
const SUPPORT = 'support@t1.example'

/** SMTP submission sends only as the user's addresses and those it holds a send right for. */
describe('submission sender check', () => {
  let s: MailServer
  let delivered = 0
  before(async () => {
    s = await startMailServer()
    await s.sharing.setAccountShare(await s.actor('alice'), 'alice' as AccountId, {
      grantee: 'bob' as PrincipalId,
      rights: {},
      send: 'on-behalf',
    })
    await s.sharing.setAccountShare(await s.actor('support'), 'support' as AccountId, {
      grantee: 'team' as PrincipalId,
      rights: { mailbox: 'lrs' },
      send: 'as',
    })
  })
  after(() => s.close())

  const submit = (headers: string, mailFrom = BOB, listener?: 'submission' | 'mx' | 'relay' | 'loose') =>
    s.send({ as: 'bob', mailFrom, to: CAROL, headers, ...(listener && { listener }) })
  /** The message carol got last, once delivered. */
  const received = async () => (await s.messages('carol', 'INBOX', ++delivered)).at(-1) as string

  it('accepts the own address unchanged', async () => {
    assert.match(await submit(`From: Bob <${BOB}>\r\nSubject: own\r\n`), /^250 /)
    const text = await received()
    assert.match(text, /^Subject: own\r$/m)
    assert.doesNotMatch(text, /^Sender:/im)
  })

  it('refuses a MAIL FROM the user may not send as, before any transaction', async () => {
    assert.equal(await submit(`From: ${BOB}\r\n`, CAROL), `550 5.7.1 <${CAROL}> is not an address you may send as`)
  })

  it('refuses a From the user may not send as, at the end of DATA', async () => {
    assert.equal(await submit(`From: ${CAROL}\r\n`), `550 5.7.1 From <${CAROL}> is not an address you may send as`)
    assert.equal(
      await submit(`From: ${BOB}, ${CAROL}\r\nSender: ${BOB}\r\n`),
      `550 5.7.1 From <${CAROL}> is not an address you may send as`,
    )
    assert.equal(
      await submit(`From: Friends: ${BOB}, ${CAROL};\r\n`),
      `550 5.7.1 From <${CAROL}> is not an address you may send as`,
    )
  })

  it('refuses a message without a From address, an unparsable From and two Senders', async () => {
    assert.equal(await submit('Subject: none\r\n'), '550 5.7.1 Message has no From address')
    assert.equal(await submit('From: not an address\r\n'), '550 5.7.1 From or Sender is not a valid address')
    assert.equal(
      await submit(`From: ${BOB}\r\nSender: ${BOB}\r\nSender: ${BOB}\r\n`),
      '550 5.7.1 More than one Sender address',
    )
  })

  it("sends as a shared account through a group's 'as' right, unchanged", async () => {
    assert.match(await submit(`From: Support <${SUPPORT}>\r\nSubject: as support\r\n`, SUPPORT), /^250 /)
    const text = await received()
    assert.match(text, /^From: Support <support@t1\.example>\r$/m)
    assert.doesNotMatch(text, /^Sender:/im)
  })

  it("sends on behalf: adds Sender naming the user, or keeps the user's own", async () => {
    assert.match(await submit(`From: Alice <${ALICE}>\r\nSubject: for alice\r\n`), /^250 /)
    assert.match(await received(), /^Sender: bob@t1\.example\r$/m)
    assert.match(await submit(`From: ${ALICE}\r\nSender: Bob <${BOB}>\r\n`), /^250 /)
    const text = await received()
    assert.equal(text.match(/^Sender:/gim)?.length, 1)
    assert.match(text, /^Sender: Bob <bob@t1\.example>\r$/m)
  })

  it('refuses on behalf with a Sender that is not the user, and a Sender without a right', async () => {
    assert.equal(
      await submit(`From: ${ALICE}\r\nSender: ${SUPPORT}\r\n`),
      `550 5.7.1 Sender <${SUPPORT}> is not an address you may send as`,
    )
    assert.equal(
      await submit(`From: ${BOB}\r\nSender: ${CAROL}\r\n`),
      `550 5.7.1 Sender <${CAROL}> is not an address you may send as`,
    )
  })

  it('accepts the null reverse-path', async () => {
    assert.match(await submit(`From: ${BOB}\r\nSubject: null path\r\n`, ''), /^250 /)
    assert.match(await received(), /^Subject: null path\r$/m)
  })

  it('is off on auth=optional listeners unless sender_check is set, and off where sender_check = false', async () => {
    assert.match(await submit(`From: ${CAROL}\r\nSubject: mx\r\n`, CAROL, 'mx'), /^250 /)
    await received()
    assert.match(await submit(`From: ${CAROL}\r\nSubject: loose\r\n`, CAROL, 'loose'), /^250 /)
    await received()
    assert.equal(
      await submit(`From: ${CAROL}\r\n`, CAROL, 'relay'),
      `550 5.7.1 <${CAROL}> is not an address you may send as`,
    )
    // unauthenticated mail to a local user is not submission
    assert.match(
      await s.send({ listener: 'relay', mailFrom: CAROL, to: CAROL, headers: `From: ${CAROL}\r\n` }),
      /^250 /,
    )
    await received()
  })

  it('applies a revoked send right at the next message', async () => {
    const alice = await s.actor('alice')
    await s.sharing.setAccountShare(alice, 'alice' as AccountId, { grantee: 'bob' as PrincipalId, remove: true })
    try {
      assert.equal(await submit(`From: ${ALICE}\r\n`), `550 5.7.1 From <${ALICE}> is not an address you may send as`)
    } finally {
      await s.sharing.setAccountShare(alice, 'alice' as AccountId, {
        grantee: 'bob' as PrincipalId,
        rights: {},
        send: 'on-behalf',
      })
    }
  })
})

describe('submission sender check without a store (an MTA-only install)', () => {
  let started: Started
  const memory = memoryDirectory({
    principals: [{ name: 'bob', emails: ['bob@t1.example'], account: null }],
    domains: [{ name: 't1.example' }],
  })
  // an address the directory resolves to bob that is not one of his listed addresses (a catch-all, an LDAP alias)
  const masked = (email: string, state: MaskedEmail['state']) => ({ email, state }) as MaskedEmail
  const directory = {
    ...memory,
    resolveAddress: async (address: string) =>
      address === 'robert@t1.example' ? memory.resolveAddress('bob@t1.example') : memory.resolveAddress(address),
    masked: {
      list: async () => [masked('quiet.otter42@t1.example', 'enabled'), masked('gone.fox10@t1.example', 'deleted')],
    } as unknown as MaskedEmailStore,
  }
  before(async () => {
    started = await start(
      {
        services: ['smtp'],
        smtp: { 'listener:submission': { host: '127.0.0.1', port: 0, tls: 'none', auth: 'required' } },
      },
      {
        queue: memoryQueue(),
        services: [
          { ref: directoryServiceRef, impl: directory },
          { ref: saslServiceRef, impl: fixtureSasl({ bob: 'pw' }, { plaintext: true }) },
        ],
      },
    )
  })
  after(() => started.stop())

  async function mail(from: string): Promise<string> {
    const c = await Client.connect(started.port)
    try {
      await c.read()
      await c.send('EHLO client.test')
      await c.send(`AUTH PLAIN ${Buffer.from('\0bob\0pw').toString('base64')}`)
      return await c.send(`MAIL FROM:<${from}>`)
    } finally {
      c.close()
    }
  }

  it('allows the own addresses and aliases resolving to the user, nothing else', async () => {
    assert.match(await mail('bob@t1.example'), /^250 /)
    assert.match(await mail('robert@t1.example'), /^250 /)
    assert.equal(await mail('carol@t1.example'), '550 5.7.1 <carol@t1.example> is not an address you may send as')
  })

  it("allows the user's masked addresses that are not deleted", async () => {
    assert.match(await mail('quiet.otter42@t1.example'), /^250 /)
    assert.equal(
      await mail('gone.fox10@t1.example'),
      '550 5.7.1 <gone.fox10@t1.example> is not an address you may send as',
    )
  })

  it('answers 451 while the directory cannot say', async () => {
    memory.failing.add('down@t1.example')
    assert.equal(await mail('down@t1.example'), '451 4.7.1 Sender check unavailable, try again later')
    assert.match(started.log.text(), /sender check failed: directory unavailable/)
  })
})
