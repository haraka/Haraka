import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { emptyDraft, recipients } from '../../src/webmail/compose.ts'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import type { Email, GetResponse, Id } from '../../src/webmail/jmap/types.ts'
import { ComposeController } from '../../src/webmail/state/compose.ts'
import { MailModel, READ_PROPERTIES } from '../../src/webmail/state/mail.ts'
import { LockedError, memoryStorage, OPENED_LIMIT, SmimeModel } from '../../src/webmail/state/smime.ts'
import { certificateDer, toPem } from '../../src/webmail/smime/certs.ts'
import { seal } from '../../src/webmail/smime/message.ts'
import { bytesOf, parseEntity, readable, toBase64 } from '../../src/webmail/smime/mime.ts'
import { BOB, type GroupwareServer, startGroupware, USER } from './support/groupware-server.ts'
import { makeCa, makeUser, p12, type TestCa, type TestUser } from './support/pki.ts'

/** S/MIME end to end through the real server: alice and bob sign, encrypt, deliver and read. */
describe('S/MIME between two accounts', () => {
  let server: GroupwareServer
  let root: TestCa
  let inter: TestCa
  let alice: { user: TestUser; client: JmapClient; mail: MailModel; smime: SmimeModel }
  let bob: typeof alice
  before(async () => {
    server = await startGroupware()
    root = await makeCa()
    inter = await makeCa('Test S/MIME Intermediate', root)
    const person = async (login: { username: string; password: string }) => {
      const user = await makeUser(inter, login.username)
      const client = await server.client(login)
      const mail = new MailModel(client)
      await mail.start()
      const smime = new SmimeModel({
        client,
        contacts: client,
        storage: memoryStorage(),
        roots: async () => bytesOf(root.pem),
        iterations: 1000,
      })
      return { user, client, mail, smime }
    }
    alice = await person(USER)
    bob = await person(BOB)
  })
  after(() => server.close())

  const send = async (from: typeof alice, to: string, subject: string, smime: { sign: boolean; encrypt: boolean }) => {
    const c = new ComposeController(
      from.mail,
      { ...emptyDraft(), to, subject, body: `Body of ${subject}`, smime },
      {
        undoSendMs: 0,
        seal: (raw, d, identity) => from.smime.seal(raw, { from: identity.email, recipients: recipients(d), ...smime }),
      },
    )
    const ok = await c.send()
    return { ok, error: c.state.error, savedId: c.state.savedId }
  }

  /**
   * Delivers the sent message to `to` the way a local delivery stores it: the stored bytes, imported into the inbox.
   * This server has no SMTP path; the webmail's suite e2e test sends through the real one.
   */
  const deliver = async (from: typeof alice, sent: { savedId: Id | null }, to: typeof alice): Promise<Email> => {
    const got = await from.client.call<GetResponse<Email>>('Email/get', {
      ids: [sent.savedId as Id],
      properties: ['blobId'],
    })
    const raw = await from.client.download((got.list[0] as Email).blobId, 'm.eml', 'message/rfc822')
    const up = await to.client.upload(raw)
    const res = await to.client.call<{ created: Record<string, { id: Id }> }>('Email/import', {
      emails: { m: { blobId: up.blobId, mailboxIds: { [to.mail.mailbox('inbox')?.id as Id]: true } } },
    })
    const g = await to.client.call<GetResponse<Email>>('Email/get', {
      ids: [res.created.m?.id as Id],
      properties: [...READ_PROPERTIES],
    })
    return g.list[0] as Email
  }

  test('S/MIME messages are recognised by their parts', () => {
    const email = (attachments: { type: string; name: string | null }[]) =>
      ({ attachments: attachments.map((a) => ({ ...a, partId: '1', blobId: 'b', size: 1 })) }) as unknown as Email
    assert.equal(SmimeModel.isSmime(email([{ type: 'application/x-pkcs7-signature', name: null }])), true)
    assert.equal(SmimeModel.isSmime(email([{ type: 'application/octet-stream', name: 'smime.p7m' }])), true)
    assert.equal(SmimeModel.isSmime(email([{ type: 'application/pdf', name: null }])), false)
    assert.equal(SmimeModel.isSmime({} as Email), false)
  })

  test('importing a .p12 stores the certificate and leaves its key unlocked', async () => {
    for (const p of [alice, bob]) {
      const info = await p.smime.importP12(p12(p.user, [inter], 'p12-pass'), 'p12-pass', 'local passphrase')
      assert.deepEqual(info.emails, [p.user.email])
      assert.equal(p.smime.state.unlocked, true)
      assert.equal(p.smime.canSign(p.user.email.toUpperCase()), true)
    }
    assert.deepEqual((await alice.smime.recipients(['bob@cal.test'])).missing, ['bob@cal.test'])
    assert.equal((await alice.smime.recipients([USER.username])).certs.length, 1)
  })

  test('bob signs to alice: verified, and alice collects bob’s certificate', async () => {
    const sent = await send(bob, USER.username, 'Signed hello', { sign: true, encrypt: false })
    assert.equal(sent.ok, true, sent.error ?? '')
    const email = await deliver(bob, sent, alice)
    assert.equal(SmimeModel.isSmime(email), true)
    const opened = await alice.smime.open(email)
    assert.equal(opened.signatures[0]?.status, 'valid', opened.signatures[0]?.reason ?? '')
    assert.equal(opened.content, null)
    assert.equal(alice.smime.open(email), alice.smime.open(email))
    assert.equal(alice.smime.opened(email), opened)
    assert.equal(alice.smime.state.certs[0]?.kind, 'collected')
    assert.equal((await alice.smime.recipients(['Bob@cal.test'])).missing.length, 0)
  })

  let secret: Email
  test('alice signs and encrypts to bob: bob decrypts and verifies; alice reads her copy in Sent', async () => {
    const sent = await send(alice, BOB.username, 'Secret plan', { sign: true, encrypt: true })
    assert.equal(sent.ok, true, sent.error ?? '')
    const email = await deliver(alice, sent, bob)
    secret = email
    assert.equal(email.preview.includes('Body of Secret plan'), false)
    const opened = await bob.smime.open(email)
    assert.equal(opened.encrypted, true)
    assert.equal(opened.error, null)
    assert.equal(opened.signatures[0]?.status, 'valid', opened.signatures[0]?.reason ?? '')
    assert.equal(readable(parseEntity(opened.content as Uint8Array)).text.trim(), 'Body of Secret plan')
    const mine = await alice.client.call<GetResponse<Email>>('Email/get', {
      ids: [sent.savedId as Id],
      properties: [...READ_PROPERTIES],
    })
    const copy = await alice.smime.open(mine.list[0] as Email)
    assert.equal(readable(parseEntity(copy.content as Uint8Array)).text.trim(), 'Body of Secret plan')
  })

  test('locked: opening says so; a wrong passphrase is refused; the right one opens it', async () => {
    const email = secret
    bob.smime.lock()
    assert.equal(bob.smime.state.unlocked, false)
    assert.equal((await bob.smime.open(email)).locked, true)
    await assert.rejects(
      bob.smime.seal(bytesOf('Subject: x\r\n\r\n'), { from: BOB.username, recipients: [], sign: true, encrypt: false }),
      LockedError,
    )
    await assert.rejects(bob.smime.unlock('nope'), /Wrong passphrase/)
    await bob.smime.unlock('local passphrase')
    assert.equal(bob.smime.state.unlocked, true)
    assert.equal((await bob.smime.open(email)).locked, false)
  })

  test('sealing explains what is missing; the draft stays a draft', async () => {
    const sent = await send(alice, 'nobody@cal.test', 'No cert', { sign: false, encrypt: true })
    assert.deepEqual([sent.ok, sent.error], [false, 'No certificate to encrypt to nobody@cal.test'])
    await assert.rejects(
      alice.smime.seal(bytesOf('Subject: x\r\n\r\n'), {
        from: 'other@cal.test',
        recipients: [],
        sign: true,
        encrypt: false,
      }),
      /no certificate for other@cal.test/,
    )
  })

  test('a sealed message the server refuses to import is reported, and the send stops', async () => {
    const c = new ComposeController(
      alice.mail,
      { ...emptyDraft(), to: BOB.username, subject: 'Refused', body: 'x', smime: { sign: true, encrypt: false } },
      { undoSendMs: 0, seal: async () => new Uint8Array() },
    )
    assert.equal(await c.send(), false)
    assert.equal(c.state.status, 'editing')
    assert.ok(c.state.error)
  })

  test('no contacts, or contacts that fail: no certificate from them', async () => {
    const failing = {
      batch: () => {
        throw new Error('down')
      },
    } as unknown as JmapClient
    for (const contacts of [null, failing]) {
      const m = new SmimeModel({
        client: alice.client,
        contacts,
        storage: memoryStorage(),
        roots: async () => bytesOf(root.pem),
      })
      assert.deepEqual((await m.recipients(['carol@cal.test'])).missing, ['carol@cal.test'])
    }
  })

  test('a contact card’s cryptoKeys certificate is used to encrypt', async () => {
    const carol = await makeUser(inter, 'carol@cal.test')
    const books = await alice.client.call<GetResponse<{ id: Id }>>('AddressBook/get', {})
    const res = await alice.client.call<{ created?: Record<string, { id: Id }> }>('ContactCard/set', {
      create: {
        c: {
          addressBookIds: { [books.list[0]?.id as Id]: true },
          name: { full: 'Carol' },
          emails: { e: { address: 'carol@cal.test' } },
          cryptoKeys: {
            k: {
              uri: `data:application/pkix-cert;base64,${toBase64(new Uint8Array(carol.cert.toSchema().toBER(false)))}`,
            },
          },
        },
      },
    })
    assert.ok(res.created?.c, JSON.stringify(res))
    const found = await alice.smime.recipients(['carol@cal.test'])
    assert.deepEqual(found.missing, [])
    // only data: URIs are read; the browser fetches nothing for a key
    const dave = await alice.client.call<{ created?: Record<string, { id: Id }> }>('ContactCard/set', {
      create: {
        a: { addressBookIds: { [books.list[0]?.id as Id]: true }, emails: { e: { address: 'dave@cal.test' } } },
        b: {
          addressBookIds: { [books.list[0]?.id as Id]: true },
          emails: { e: { address: 'dave@cal.test' } },
          cryptoKeys: { k: { uri: 'https://keys.example/dave.cer' } },
        },
      },
    })
    assert.equal(Object.keys(dave.created ?? {}).length, 2)
    assert.deepEqual((await alice.smime.recipients(['dave@cal.test'])).missing, ['dave@cal.test'])
  })

  test('trusting and forgetting certificates', async () => {
    const other = await makeCa('Other Root')
    assert.equal(
      await alice.smime.trust(bytesOf(other.pem + toPem(new Uint8Array(root.cert.toSchema().toBER(false))))),
      2,
    )
    assert.equal(alice.smime.state.certs.filter((c) => c.kind === 'trusted').length, 2)
    for (const c of alice.smime.state.certs) await alice.smime.removeCert(c.fingerprint)
    assert.equal(alice.smime.state.certs.length, 0)
    await alice.smime.removeIdentity(alice.smime.state.identities[0]?.fingerprint as string)
    assert.deepEqual([alice.smime.state.identities.length, alice.smime.state.unlocked], [0, false])
  })
})

test('only a trusted signer’s certificate is collected; message results are kept for the latest opened', async () => {
  const root = await makeCa()
  const known = await makeUser(root, 'known@x.test')
  const stranger = await makeUser(await makeCa('Stranger Root'), 'stranger@x.test')
  const signed = (u: TestUser) =>
    seal(bytesOf(`From: ${u.email}\r\nSubject: s\r\nContent-Type: text/plain\r\n\r\nhi\r\n`), {
      sign: { cert: u.cert, chain: [], key: u.key },
    })
  const raws = new Map([
    ['known', await signed(known)],
    ['stranger', await signed(stranger)],
  ])
  // the download is all SmimeModel asks of the server
  const client = {
    download: async (blobId: string) => new Blob([raws.get(blobId) as Uint8Array<ArrayBuffer>]),
  } as unknown as JmapClient
  const storage = memoryStorage()
  const m = new SmimeModel({ client, storage, roots: async () => bytesOf(root.pem) })
  const email = (id: string, u: TestUser) =>
    ({
      id,
      blobId: u === known ? 'known' : 'stranger',
      receivedAt: new Date().toISOString(),
      from: [{ name: null, email: u.email }],
    }) as unknown as Email
  assert.equal((await m.open(email('s', stranger))).signatures[0]?.status, 'untrusted')
  assert.deepEqual(await storage.certs.all(), [])
  assert.equal((await m.open(email('k', known))).signatures[0]?.status, 'valid')
  assert.equal((await storage.certs.all()).length, 1)
  for (let i = 0; i < OPENED_LIMIT - 1; i++) await m.open(email(`n${i}`, known))
  assert.equal(m.opened(email('s', stranger)), undefined)
  assert.ok(m.opened(email('k', known)) !== undefined)
  // opening a message again makes it the most recently used: the next one pushes out the least recently opened
  await m.open(email('k', known))
  await m.open(email('n-last', known))
  assert.ok(m.opened(email('k', known)) !== undefined)
  assert.equal(m.opened(email('n0', known)), undefined)
  assert.ok(m.opened(email('n-last', known)) !== undefined)
  // a failed open is not kept: the next one runs again
  await assert.rejects(
    m.open(email('gone', known), { download: async () => Promise.reject(new Error('offline')) } as never),
  )
  assert.equal((await m.open(email('gone', known))).signatures[0]?.status, 'valid')
})

test('trusting a signer pins its certificate for that address; it never becomes an anchor', async () => {
  const root = await makeCa('Pin Root')
  const mallory = await makeCa('Mallory')
  const mal = await makeUser(mallory, 'mal@evil.test')
  const ceo = await makeUser(mallory, 'ceo@corp.test')
  const signed = (u: TestUser, chain: TestCa[]) =>
    seal(bytesOf(`From: ${u.email}\r\nContent-Type: text/plain\r\n\r\nhi\r\n`), {
      sign: { cert: u.cert, chain: chain.map((c) => c.cert), key: u.key },
    })
  const raw = new Map<string, Uint8Array>([
    ['mal', await signed(mal, [])],
    ['ceo', await signed(ceo, [mallory])],
  ])
  const client = { download: async (blobId: string) => new Blob([raw.get(blobId) as Uint8Array<ArrayBuffer>]) }
  const smime = new SmimeModel({
    client: client as unknown as JmapClient,
    storage: memoryStorage(),
    roots: async () => bytesOf(root.pem),
    iterations: 1000,
  })
  const email = (id: string, from: string) =>
    ({
      id: `${id}:${from}`,
      blobId: id,
      receivedAt: new Date().toISOString(),
      from: [{ name: null, email: from }],
    }) as unknown as Email
  assert.equal((await smime.open(email('mal', 'mal@evil.test'))).signatures[0]?.status, 'untrusted')
  await smime.pin(certificateDer(mal.cert), 'MAL@evil.test')
  assert.deepEqual(
    smime.state.certs.map((c) => [c.kind, c.address]),
    [['pinned', 'mal@evil.test']],
  )
  assert.equal((await smime.open(email('mal', 'mal@evil.test'))).signatures[0]?.status, 'valid')
  await smime.pin(certificateDer(mallory.cert), 'ceo@corp.test')
  assert.equal((await smime.open(email('ceo', 'ceo@corp.test'))).signatures[0]?.status, 'untrusted')
})
