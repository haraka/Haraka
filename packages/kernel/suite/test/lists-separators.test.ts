import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef, migrate, openSqliteDb, SqlDirectory } from '#auth'
import { type AccountId, createLogger, type DomainName } from 'haraka/core'
import { ListStore, listSettings, listSettingsDefaults, migrateLists } from '#lists'
import type { QueueItem } from 'haraka/queue'
import { storeServiceRef } from '#store'
import { waitFor } from '@haraka/testing'
import { memoryQueue } from './deliver/support/memory-queue.ts'
import { stored } from './deliver/support/harness.ts'
import { Authenticator, createSaslService, plainMechanism, saslServiceRef } from 'haraka/sasl'
import { Client, type Started, start } from '../../haraka/test/support.ts'

/** A list on a domain whose only subaddress separator is `-`: the list's own `+` addresses must still reach it. */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-lists-sep-'))
const dirDb = openSqliteDb(':memory:')
const queue = memoryQueue()
const directory = new SqlDirectory({ db: dirDb, separators: '+' })
const auth = new Authenticator({
  directory,
  log: createLogger({ sinks: [] }, { scope: 'boot' }),
  policy: { plaintextWithoutTls: true },
})
let s: Started

async function rcpt(from: string, to: string): Promise<string> {
  const c = await Client.connect(s.port)
  try {
    await c.read()
    await c.send('EHLO client.test')
    await c.send(`MAIL FROM:<${from}>`)
    return await c.send(`RCPT TO:<${to}>`)
  } finally {
    c.close()
  }
}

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
    assert.match(await c.send(`RCPT TO:<${to}>`), /^250 /, to)
    await c.send('DATA')
    c.write(`${message.replace(/\n/g, '\r\n')}\r\n.\r\n`)
    assert.match(await c.read(), /^250 /)
  } finally {
    c.close()
  }
}

async function remote(to: string): Promise<{ item: QueueItem; text: string }[]> {
  const { items } = await queue.list({ class: 'remote' }, { limit: 1000 })
  const out = []
  for (const item of items.filter((i) => i.rcpts.some((r) => r.address.address === to)))
    out.push({ item, text: Buffer.from(await new Response(await queue.body(item.id)).arrayBuffer()).toString() })
  return out
}

const inbox = (account: string) => stored(s.server.services.get(storeServiceRef), account, 'INBOX').catch(() => '')

const post = async (subject: string) => {
  await send('alice@dash.test', 'team@dash.test', `From: alice@dash.test\nSubject: ${subject}\n\nHello.`, 'alice')
  await waitFor(async () => (await inbox('alice')).includes(subject), `alice's copy of ${subject}`)
}

const dsn = (to: string) =>
  [
    'From: MAILER-DAEMON@remote.test',
    'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
    '',
    '--b',
    'Content-Type: message/delivery-status',
    '',
    'Reporting-MTA: dns; remote.test',
    '',
    `Final-Recipient: rfc822; ${to}`,
    'Action: failed',
    'Status: 5.1.1',
    '--b--',
  ].join('\n')

before(async () => {
  await migrate(dirDb)
  await directory.admin.upsertDomain({ name: 'dash.test' as DomainName, tenant: null, kind: 'local', separators: '-' })
  const base = { tenant: null, disabled: false } as const
  const alice = await directory.admin.upsertPrincipal({
    ...base,
    kind: 'individual',
    name: 'alice',
    account: 'alice' as AccountId,
    emails: ['alice@dash.test'],
  })
  await directory.admin.setPassword(alice.id, PASSWORD)
  const team = await directory.admin.upsertPrincipal({
    ...base,
    kind: 'list',
    name: 'team',
    account: null,
    emails: ['team@dash.test'],
    members: [alice.id],
  })
  await directory.admin.upsertPrincipal({
    ...base,
    kind: 'list',
    name: 'plain',
    account: null,
    emails: ['plain@dash.test'],
    members: [alice.id],
  })
  const listsDb = openSqliteDb(path.join(tmp, 'lists.sqlite'))
  await migrateLists(listsDb)
  const store = new ListStore(listsDb)
  await store.putSettings(listSettings({ owners: ['alice@dash.test'] }, listSettingsDefaults(team.id)))
  await store.setStatus(team.id, 'far@remote.test', 'active')
  await store.setStatus(team.id, 'gone@remote.test', 'active')
  await listsDb.close()
  s = await start(
    {
      services: ['store', 'smtp', 'deliver', 'lists'],
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      lists: { main: { url: 'https://mail.dash.test' }, store: { path: path.join(tmp, 'lists.sqlite') } },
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
      ],
    },
  )
})

after(async () => {
  await s?.stop()
  await dirDb.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('a mailing list on a domain whose separators are `-` only', () => {
  it('RCPT TO: + is no subaddress for an account or a plain list there, - is', async () => {
    assert.match(await rcpt('x@remote.test', 'alice+tag@dash.test'), /^550 5\.1\.1 /)
    assert.match(await rcpt('x@remote.test', 'plain+tag@dash.test'), /^550 5\.1\.1 /)
    assert.match(await rcpt('x@remote.test', 'alice-tag@dash.test'), /^250 /)
  })

  it('a post goes out with the + VERP and List-Unsubscribe addresses, and the mailto unsubscribes', async () => {
    await post('First')
    const gone = await waitFor(async () => (await remote('gone@remote.test'))[0], 'the copy to gone@')
    assert.match(gone?.item.mailFrom.address as string, /^team\+bounces-[0-9a-f]{20}@dash\.test$/)
    const mailto = /<mailto:(team\+unsubscribe-[0-9a-f]{20}@dash\.test)>/.exec(gone?.text as string)?.[1] as string
    assert.ok(mailto, gone?.text)
    await send('gone@remote.test', mailto, 'From: gone@remote.test\nSubject: unsubscribe\n\n')
    await waitFor(() => s.log.text().includes('gone@remote.test unsubscribed by mail'), 'the unsubscribe')
    await post('Second')
    await waitFor(async () => (await remote('far@remote.test')).length === 2, 'far gets the second post')
    assert.equal((await remote('gone@remote.test')).length, 1)
  })

  it('hard bounces to the VERP return path disable the member', async () => {
    const verp = (await remote('far@remote.test'))[0]?.item.mailFrom.address as string
    for (let i = 0; i < 3; i++) await send('', verp, dsn('far@remote.test'))
    await waitFor(() => s.log.text().includes('far@remote.test disabled after 3 hard bounces'), 'the member disabled')
    await post('Third')
    assert.equal((await remote('far@remote.test')).length, 2)
  })

  it('subscribe by mail to team+subscribe@ and team-join@, confirmed by a reply to team+confirm-<token>@', async () => {
    await send('new@remote.test', 'team+subscribe@dash.test', 'From: new@remote.test\nSubject: subscribe\n\n')
    const confirm = await waitFor(async () => (await remote('new@remote.test'))[0], 'the confirmation request')
    assert.match(confirm?.text as string, /^From: team <team\+owner@dash\.test>\r\n/m)
    assert.equal(confirm?.item.mailFrom.address, 'team+bounces@dash.test')
    const reply = /Reply-To: <(team\+confirm-[0-9a-f]{32}@dash\.test)>/.exec(confirm?.text as string)?.[1] as string
    await send('new@remote.test', reply, 'From: new@remote.test\nSubject: Re: confirm\n\nyes')
    await waitFor(() => s.log.text().includes('new@remote.test: subscribe'), 'the subscription confirmed')
    await send('joiner@remote.test', 'team-join@dash.test', 'From: joiner@remote.test\nSubject: join\n\n')
    await waitFor(async () => (await remote('joiner@remote.test')).length === 1, 'the second confirmation request')
    await post('Fourth')
    await waitFor(
      async () => (await remote('new@remote.test')).some((c) => c.text.includes('Fourth')),
      'the new member gets posts',
    )
  })
})
