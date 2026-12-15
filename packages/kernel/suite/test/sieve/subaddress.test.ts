// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Sieve scripts write variables as ${name}
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { migrate, openSqliteDb, SqlDirectory } from '#auth'
import type { AccountId, DomainName } from 'haraka/core'
import { createDeliverService, type RecipientOutcome } from '#deliver'
import { createSieveRunner, metadataScriptStore } from '#sieve'
import { logger, makeItem, memoryStore } from '../deliver/support/harness.ts'

/** Sieve's RFC 5233 :user and :detail on the recipient follow the delivery's address resolution. */
const db = openSqliteDb(':memory:')
const directory = new SqlDirectory({ db, separators: '+' })
const store = memoryStore()
const scripts = metadataScriptStore(store)
const deliverer = createDeliverService({
  directory,
  store,
  log: logger().log,
  sieve: createSieveRunner({ scripts, store, me: 'mx.example.com', send: async () => {} }),
})

before(async () => {
  await migrate(db)
  const domain = (name: string, separators: string) =>
    directory.admin.upsertDomain({ name: name as DomainName, tenant: null, kind: 'local', separators })
  await domain('dash.test', '-')
  await domain('both.test', '+-')
  for (const [name, address] of [
    ['matt', 'matt@dash.test'],
    ['mary', 'mary@both.test'],
    ['mary-jane', 'mary-jane@both.test'],
  ] as const)
    await directory.admin.upsertPrincipal({
      kind: 'individual',
      name,
      tenant: null,
      account: name as AccountId,
      emails: [address],
      disabled: false,
    })
})
after(() => db.close())

const activate = async (account: string, source: string) => {
  const s = await scripts.put(account as AccountId, 'main', source)
  await scripts.activate(account as AccountId, s.id)
}

async function deliver(rcpt: string, headers = ''): Promise<RecipientOutcome> {
  const text = `From: a@remote.example\r\nTo: ${rcpt}\r\n${headers}Subject: hi\r\n\r\nHello.\r\n`
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text))
      c.close()
    },
  })
  const out = await deliverer.deliver(makeItem([rcpt], { from: 'a@remote.example' }), body)
  return out.get(rcpt) as RecipientOutcome
}

const mailbox = (o: RecipientOutcome) => (o.outcome === 'stored' ? o.mailbox.name : o.outcome)

const PARTS = `require ["envelope", "subaddress", "fileinto", "mailbox", "variables"];
if envelope :matches :user "to" "*" { set "u" "\${1}"; }
if envelope :matches :detail "to" "*" { fileinto :create "\${u}.\${1}"; }`

describe('Sieve subaddress tests use the delivery resolution', () => {
  it('on a - domain: envelope :detail "to" "news" files matt-news@, whose :user is matt', async () => {
    await activate(
      'matt',
      'require ["envelope", "subaddress", "fileinto", "mailbox"]; if envelope :detail "to" "news" { fileinto :create "News"; }',
    )
    assert.equal(mailbox(await deliver('matt-news@dash.test')), 'News')
    assert.equal(mailbox(await deliver('matt@dash.test')), 'INBOX')
    await activate('matt', PARTS)
    assert.equal(mailbox(await deliver('matt-news@dash.test')), 'matt.news')
  })

  it('on a +- domain: mary-jane+news@ is user mary-jane, detail news; mary-jane@ has no detail', async () => {
    await activate('mary-jane', PARTS)
    assert.equal(mailbox(await deliver('mary-jane+news@both.test')), 'mary-jane.news')
    assert.equal(mailbox(await deliver('mary-jane@both.test')), 'INBOX')
    await activate('mary', PARTS)
    assert.equal(mailbox(await deliver('mary-news@both.test')), 'mary.news')
  })

  it("header addresses split with their domain's separators when it is the recipient's, else at +", async () => {
    await activate(
      'matt',
      `require ["subaddress", "fileinto", "mailbox"];
if address :detail "cc" "list" { fileinto :create "Lists"; }
if address :detail "to" "news" { fileinto :create "News"; }`,
    )
    assert.equal(mailbox(await deliver('matt-news@dash.test')), 'News')
    assert.equal(mailbox(await deliver('matt@dash.test', 'Cc: ann+list@remote.example\r\n')), 'Lists')
    assert.equal(mailbox(await deliver('matt@dash.test', 'Cc: ann-list@remote.example\r\n')), 'INBOX')
  })
})
