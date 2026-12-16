import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef, migrate, openSqliteDb, SqlDirectory } from '#auth'
import { type AccountId, createLogger, dnsServiceRef, type PrincipalId, suppressionListRef } from 'haraka/core'
import { ListStore, listSettings, listSettingsDefaults, migrateLists } from '#lists'
import type { QueueItem } from 'haraka/queue'
import { sharingServiceRef, storeServiceRef } from '#store'
import { waitFor } from '@haraka/testing'
import { generateKeyPairSync } from 'node:crypto'
import { dkimKey, dkimKeyStoreRef, memoryKeyStore } from 'haraka/outbound'
import { zoneResolver } from '../../../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from './deliver/support/memory-queue.ts'
import { stored } from './deliver/support/harness.ts'
import { Authenticator, createSaslService, plainMechanism, saslServiceRef } from 'haraka/sasl'
import { Client, type Started, start } from '../../haraka/test/support.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-lists-'))
const dirDb = openSqliteDb(':memory:')
const queue = memoryQueue()
const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
let s: Started
let team: PrincipalId
let alice: PrincipalId
const directory = new SqlDirectory({ db: dirDb })
const auth = new Authenticator({
  directory,
  log: createLogger({ sinks: [] }, { scope: 'boot' }),
  policy: { plaintextWithoutTls: true },
})

const PASSWORD = 'list-member-password'

/** `login`: submits as that user (AUTH PLAIN), as a member posting from its own address would. */
async function send(from: string, to: string, message: string, login?: string): Promise<void> {
  const c = await Client.connect(s.port)
  try {
    await c.read()
    await c.send('EHLO client.test')
    if (login)
      assert.match(await c.send(`AUTH PLAIN ${Buffer.from(`\0${login}\0${PASSWORD}`).toString('base64')}`), /^235 /)
    assert.match(await c.send(`MAIL FROM:<${from}>`), /^250 /)
    assert.match(await c.send(`RCPT TO:<${to}>`), /^250 /)
    await c.send('DATA')
    c.write(`${message.replace(/\n/g, '\r\n')}\r\n.\r\n`)
    assert.match(await c.read(), /^250 /)
  } finally {
    c.close()
  }
}

/** Remote queue items for `to` (copies the list sent out), with their bodies. */
async function remote(to: string): Promise<{ item: QueueItem; text: string }[]> {
  const { items } = await queue.list({ class: 'remote' }, { limit: 1000 })
  const out = []
  for (const item of items.filter((i) => i.rcpts.some((r) => r.address.address === to)))
    out.push({ item, text: Buffer.from(await new Response(await queue.body(item.id)).arrayBuffer()).toString() })
  return out
}

const inbox = (account: string) => stored(s.server.services.get(storeServiceRef), account, 'INBOX').catch(() => '')

before(async () => {
  await migrate(dirDb)
  await directory.admin.upsertDomain({ name: 'local.test' as never, tenant: null, kind: 'local' })
  const person = (name: string) =>
    directory.admin.upsertPrincipal({
      kind: 'individual',
      name,
      tenant: null,
      account: name as AccountId,
      emails: [`${name}@local.test`],
      disabled: false,
    })
  alice = (await person('alice')).id
  await directory.admin.setPassword(alice, PASSWORD)
  await person('owner')
  await person('team-help')
  const list = await directory.admin.upsertPrincipal({
    kind: 'list',
    name: 'team',
    displayName: 'Team',
    tenant: null,
    account: null,
    emails: ['team@local.test'],
    members: [alice],
    disabled: false,
  })
  team = list.id
  await directory.admin.upsertPrincipal({
    kind: 'list',
    name: 'plain',
    tenant: null,
    account: null,
    emails: ['plain@local.test'],
    members: [alice],
    disabled: false,
  })
  const listsDb = openSqliteDb(path.join(tmp, 'lists.sqlite'))
  await migrateLists(listsDb)
  const store = new ListStore(listsDb)
  await store.putSettings(
    listSettings(
      { owners: ['owner@local.test'], subjectPrefix: '[team]', archiveAccess: 'public' },
      listSettingsDefaults(team),
    ),
  )
  await store.setStatus(team, 'far@remote.test', 'active')
  await listsDb.close()
  s = await start(
    {
      services: ['store', 'smtp', 'deliver', 'lists', 'suppression'],
      plugins: ['fbl'],
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      suppression: { sqlite: { path: path.join(tmp, 'suppression.sqlite') }, fbl: { addresses: 'fbl@local.test' } },
      lists: {
        main: { url: 'https://mail.local.test', trusted_authserv_id: 'mx.front.test' },
        store: { path: path.join(tmp, 'lists.sqlite') },
        limits: { per_ip: 4, per_address: 0, global: 0 },
      },
      arc: { seal: { domain: 'local.test' } },
      http: { admin: { token: 't0k3n' } },
    },
    {
      queue,
      services: [
        { ref: directoryServiceRef, impl: directory },
        {
          ref: saslServiceRef,
          impl: createSaslService({
            authenticator: auth,
            mechanisms: [plainMechanism(auth)],
          }),
        },
        { ref: dkimKeyStoreRef, impl: memoryKeyStore([dkimKey('local.test', 'mx1', key)]) },
        {
          ref: dnsServiceRef,
          impl: zoneResolver({
            '_dmarc.strict.test': { TXT: ['v=DMARC1; p=reject'] },
            'strict.test': { A: ['192.0.2.9'] },
          }),
        },
      ],
    },
  )
})

after(async () => {
  await s?.stop()
  await dirDb.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('mailing lists end to end (SMTP in, queue out)', () => {
  it('posts: each member gets a copy, local members through delivery, remote ones with VERP and one-click', async () => {
    await send(
      'alice@local.test',
      'team@local.test',
      'From: Alice <alice@local.test>\nSubject: Plans\n\nHi all.',
      'alice',
    )
    const far = await waitFor(async () => (await remote('far@remote.test'))[0], 'the remote copy')
    assert.match(far?.item.mailFrom.address as string, /^team\+bounces-[0-9a-f]{20}@local\.test$/)
    assert.match(far?.text as string, /\r\nList-Id: Team <team\.local\.test>\r\n/)
    assert.match(far?.text as string, /\r\nSubject: \[team\] Plans\r\n/)
    assert.match(far?.text as string, /\r\nList-Unsubscribe: <https:\/\/mail\.local\.test\/lists\/unsubscribe\?/)
    // RFC 8058 §4: the one-click headers are under the list domain's DKIM signature, and the copy is ARC-sealed
    assert.match(
      far?.text as string,
      /\r\nDKIM-Signature:[\s\S]*d=local\.test;[\s\S]*h=[^;]*list-unsubscribe:list-unsubscribe-post/i,
    )
    assert.match(far?.text as string, /^ARC-Seal: i=1; [\s\S]*d=local\.test;/)
    assert.ok(s.server.health().checks.some((c) => c.name === 'lists' && c.ok))
    const local = await waitFor(
      async () => (await inbox('alice')).includes('[team] Plans') && inbox('alice'),
      'alice copy',
    )
    assert.match(local as string, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/)
  })

  it('moderation: a non-member post from a p=reject domain is held, approved by an owner reply, sent with From rewritten', async () => {
    await send('zoe@strict.test', 'team@local.test', 'From: Zoe <zoe@strict.test>\nSubject: Offer\n\nBuy now.')
    const notice = await waitFor(async () => {
      const t = await inbox('owner')
      return t.includes('held for approval') && t
    }, 'the moderation notice')
    const approve = /Reply-To: <(team\+approve-[0-9a-f]+-[0-9a-f]+@local\.test)>/.exec(notice as string)?.[1] as string
    assert.equal((await remote('far@remote.test')).length, 1)
    await send('owner@local.test', approve, 'From: owner@local.test\nSubject: Re: held\n\nok')
    const copies = await waitFor(async () => {
      const r = await remote('far@remote.test')
      return r.length === 2 && r
    }, 'the approved post')
    const t = (copies as { text: string }[]).find((c) => c.text.includes('Offer'))?.text as string
    assert.match(t, /\r\nFrom: Zoe via Team <team@local\.test>\r\n/)
    assert.match(t, /\r\nX-Original-From: Zoe <zoe@strict\.test>\r\n/)
  })

  it("lists.ini trusted_authserv_id: a plain SMTP client's field with that id vouches for nobody", async () => {
    const held = () => s.log.text().split('post from alice@local.test held for moderation').length
    const before = held()
    await send(
      'mallory@remote.test',
      'team@local.test',
      'Authentication-Results: mx.front.test; dkim=pass header.d=local.test\nFrom: alice@local.test\nSubject: Me\n\nx',
    )
    await waitFor(() => held() > before, 'the post held')
  })

  it('subscribe by mail with a confirmation reply; one-click unsubscribe over HTTPS POST', async () => {
    await send('new@remote.test', 'team+subscribe@local.test', 'From: new@remote.test\nSubject: subscribe\n\n')
    const confirm = await waitFor(async () => (await remote('new@remote.test'))[0], 'confirmation')
    const reply = /Reply-To: <(team\+confirm-[0-9a-f]{32}@local\.test)>/.exec(confirm?.text as string)?.[1] as string
    await send('new@remote.test', reply, 'From: new@remote.test\nSubject: Re: confirm\n\nyes')
    await send('alice@local.test', 'team@local.test', 'From: alice@local.test\nSubject: Second\n\nHello.', 'alice')
    const copy = await waitFor(
      async () => (await remote('new@remote.test')).find((c) => c.text.includes('Second')),
      'a post to the new member',
    )
    const url = /\r\nList-Unsubscribe: <https:\/\/mail\.local\.test(\/lists\/unsubscribe\?[^>]+)>/.exec(
      copy?.text as string,
    )?.[1] as string
    const res = await fetch(`http://127.0.0.1:${s.http}${url}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    })
    assert.equal(res.status, 200)
    await res.text()
    await send('alice@local.test', 'team@local.test', 'From: alice@local.test\nSubject: Third\n\nHello.', 'alice')
    await waitFor(async () => (await remote('far@remote.test')).some((c) => c.text.includes('Third')), 'the third post')
    assert.ok(!(await remote('new@remote.test')).some((c) => c.text.includes('Third')))
  })

  it('conventional command addresses: RCPT TO takes team-subscribe@, which asks for confirmation; an account there keeps its mail; a plain list has none', async () => {
    // `send` asserts the RCPT TO reply is 250
    await send('joiner@remote.test', 'team-subscribe@local.test', 'From: joiner@remote.test\nSubject: join\n\n')
    const confirm = await waitFor(async () => (await remote('joiner@remote.test'))[0], 'confirmation')
    assert.match(confirm?.text as string, /\r\nSubject: "Confirm: subscribe team@local\.test"\r\n/)
    assert.match(confirm?.text as string, /\r\nReply-To: <team\+confirm-[0-9a-f]{32}@local\.test>\r\n/)
    await send('alice@local.test', 'team-help@local.test', 'From: alice@local.test\nSubject: Desk\n\nHi.')
    await waitFor(async () => (await inbox('team-help')).includes('Subject: Desk'), 'the account copy')
    assert.ok(!(await inbox('alice')).includes('Help for team'))
    const c = await Client.connect(s.port)
    try {
      await c.read()
      await c.send('EHLO client.test')
      await c.send('MAIL FROM:<joiner@remote.test>')
      assert.match(await c.send('RCPT TO:<team-sub@local.test>'), /^550 5\.1\.1 /)
      // a plain distribution list (no list settings) has no command addresses
      assert.match(await c.send('RCPT TO:<plain-subscribe@local.test>'), /^550 5\.1\.1 /)
      assert.match(await c.send('RCPT TO:<plain+sub@local.test>'), /^250 /)
    } finally {
      c.close()
    }
  })

  it('the subscribe form answers 429 once one client IP is over lists.ini [limits] per_ip', async () => {
    const statuses: number[] = []
    for (let n = 0; n < 5 && statuses.at(-1) !== 429; n++) {
      const res = await fetch(`http://127.0.0.1:${s.http}/lists/subscribe`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ l: 'team@local.test', email: `web${n}@remote.test` }).toString(),
      })
      await res.text()
      statuses.push(res.status)
    }
    assert.equal(statuses.at(-1), 429)
    assert.ok(statuses.slice(0, -1).every((st) => st === 200))
    await waitFor(() => s.log.text().includes('more than 4 requests from 127.0.0.1'), 'the limit logged')
  })

  it("fbl: a complaint report whose reported message has a member's VERP return path suppresses that member", async () => {
    const verp = (await remote('far@remote.test'))[0]?.item.mailFrom.address as string
    const report = (returnPath: string) =>
      [
        'From: fbl@isp.test',
        'Subject: complaint',
        'Content-Type: multipart/report; report-type=feedback-report; boundary="b"',
        '',
        '--b',
        'Content-Type: message/feedback-report',
        '',
        'Feedback-Type: abuse',
        'Original-Rcpt-To: other@remote.test',
        '--b',
        'Content-Type: text/rfc822-headers',
        '',
        `Return-Path: <${returnPath}>`,
        'From: Alice <alice@local.test>',
        'Subject: [team] Plans',
        '--b--',
      ].join('\n')
    const suppression = s.server.services.get(suppressionListRef)
    const ignored = () => s.log.text().split('feedback report ignored').length - 1
    for (const forged of [verp.replace(/-[0-9a-f]{20}@/, '-0123456789abcdef0123@'), 'team+bounces-zz@local.test']) {
      const before = ignored()
      await send('fbl@isp.test', 'fbl@local.test', report(forged))
      await waitFor(() => ignored() > before, 'the forged report ignored')
    }
    assert.deepEqual(await suppression.check(null, ['far@remote.test', 'other@remote.test']), [null, null])
    await send('fbl@isp.test', 'fbl@local.test', report(verp))
    const entry = await waitFor(async () => (await suppression.check(null, ['far@remote.test']))[0], 'the complaint')
    assert.equal(entry?.reason, 'complaint')
    assert.deepEqual(await suppression.check(null, ['other@remote.test']), [null])
    await suppression.remove(null, 'far@remote.test')
  })

  it('bounces: three hard bounces to a member VERP address disable it', async () => {
    const verp = (await remote('far@remote.test'))[0]?.item.mailFrom.address as string
    const dsn = [
      'From: MAILER-DAEMON@remote.test',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
      '',
      '--b',
      'Content-Type: message/delivery-status',
      '',
      'Reporting-MTA: dns; remote.test',
      '',
      'Final-Recipient: rfc822; far@remote.test',
      'Action: failed',
      'Status: 5.1.1',
      '--b--',
    ].join('\n')
    for (let i = 0; i < 3; i++) await send('', verp, dsn)
    await waitFor(() => s.log.text().includes('far@remote.test disabled after 3 hard bounces'), 'the member disabled')
    const before = (await remote('far@remote.test')).length
    await send('alice@local.test', 'team@local.test', 'From: alice@local.test\nSubject: Fourth\n\nHello.', 'alice')
    await waitFor(async () => (await inbox('alice')).includes('Fourth'), 'the fourth post')
    assert.equal((await remote('far@remote.test')).length, before)
  })
  it('archive: turned on, it is the list account INBOX, which members read; the web shows it once it has a post', async () => {
    const put = async (body: object) => {
      const res = await fetch(`http://127.0.0.1:${s.http}/api/v1/lists/${team}`, {
        method: 'PUT',
        headers: { authorization: 'Bearer t0k3n', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      await res.text()
      return res.status
    }
    const get = async (p: string) => (await fetch(`http://127.0.0.1:${s.http}/lists/team@local.test/${p}`)).text()
    assert.equal(await put({ archive: true, archiveAccess: 'members' }), 200)
    const account = (await directory.principal(team))?.account as AccountId
    const sharing = s.server.services.get(sharingServiceRef)
    const member = await sharing.openMail(await sharing.actor(alice), account)
    assert.deepEqual(
      (await member.mailboxes()).map((m) => [m.name, m.myRights]),
      [['INBOX', 'lrs']],
    )
    await member.close()
    const owner = await sharing.actor((await directory.lookup('owner'))?.id as PrincipalId)
    await assert.rejects(sharing.openMail(owner, account))
    // a local subscriber reads it too, until it leaves
    const subscriber = async (method: string) => {
      const res = await fetch(`http://127.0.0.1:${s.http}/api/v1/lists/${team}/subscribers/owner@local.test`, {
        method,
        headers: { authorization: 'Bearer t0k3n', 'content-type': 'application/json' },
        ...(method === 'PUT' && { body: JSON.stringify({ status: 'active' }) }),
      })
      await res.text()
      return res.status
    }
    assert.equal(await subscriber('PUT'), 204)
    const view = await sharing.openMail(owner, account)
    assert.deepEqual(
      (await view.mailboxes()).map((m) => m.myRights),
      ['lrs'],
    )
    await view.close()
    assert.equal(await subscriber('DELETE'), 204)
    await assert.rejects(sharing.openMail(owner, account))

    assert.equal(await put({ archiveAccess: 'public' }), 200)
    assert.doesNotMatch(await get(''), /Read the archive/)
    assert.match(await get('archive/'), /No posts yet/)
    await send(
      'alice@local.test',
      'team@local.test',
      'From: Alice <alice@local.test>\nSubject: Archived\nMessage-ID: <arch1@local.test>\n\nKeep this one.',
      'alice',
    )
    const copy = await waitFor(async () => {
      const t = await inbox('alice')
      return t.includes('Archived') && t
    }, 'the member copy')
    const link =
      /\nArchived-At: <https:\/\/mail\.local\.test(\/lists\/team@local\.test\/archive\/msg\/arch1@local\.test)>/.exec(
        copy as string,
      )?.[1] as string
    assert.ok(link, copy as string)
    const page = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${s.http}${link}`)
      const text = await res.text()
      return res.status === 200 && text
    }, 'the archived post')
    assert.match(page as string, /<h1>\[team\] Archived<\/h1>/)
    assert.match(page as string, /Keep this one\./)
    assert.match(page as string, /Alice &lt;al…@local\.test&gt;/)
    const month = new Date().toISOString().slice(0, 7)
    const index = await fetch(`http://127.0.0.1:${s.http}/lists/team@local.test/archive/${month}`)
    assert.match(await index.text(), /\/msg\/arch1@local\.test">\[team\] Archived<\/a>/)
    assert.match(await get(''), /Read the archive/)

    assert.equal(await put({ archiveAccess: 'off' }), 200)
    await assert.rejects(sharing.openMail(await sharing.actor(alice), account))
  })
})

describe('the lists service config', () => {
  it('refuses postgres without a url', async () => {
    await assert.rejects(
      start(
        { services: ['lists'], lists: { store: { backend: 'postgres' } } },
        { services: [{ ref: directoryServiceRef, impl: new SqlDirectory({ db: dirDb }) }] },
      ),
      /lists\.ini \[store\] url is required for postgres/,
    )
  })
})
