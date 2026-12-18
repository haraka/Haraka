import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { dkimVerify } from 'mailauth/lib/dkim/verify.js'
import { type DirectoryBackend, directoryServiceRef } from 'haraka-suite/auth'
import type { AccountId, PrincipalId } from '#core'
import { definePlugin } from 'haraka'
import { dkimKey, dkimKeyStoreRef, memoryKeyStore } from '#outbound'
import { memoryDirectory } from '../../suite/test/deliver/support/directory.ts'
import { decoded, treeOf } from './body-filter-support.ts'
import { memoryQueue, type Started, start } from './support.ts'

const memory = memoryDirectory({
  principals: [{ name: 'alice', emails: ['alice@local.test'], account: 'acct-alice' as AccountId }],
  domains: [{ name: 'local.test', tenant: null }],
})
const directory: DirectoryBackend = {
  ...memory,
  principalByAccount: async (account) => (account === 'acct-alice' ? memory.principal('alice' as PrincipalId) : null),
  verifyPassword: async (_id, password) =>
    ({ ok: password === 'secret' }) as Awaited<ReturnType<DirectoryBackend['verifyPassword']>>,
}
const AUTH = { authorization: `Basic ${Buffer.from('alice@local.test:secret').toString('base64')}` }
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission']
const A = 'acct-alice'
// biome-ignore lint/suspicious/noExplicitAny: the test walks JMAP JSON responses freely
type Json = any
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const keys = memoryKeyStore([
  dkimKey('local.test', 'k1', rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string),
])
const resolver = async (name: string, type: string) => {
  if (type !== 'TXT' || name !== 'k1._domainkey.local.test')
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  return [[`v=DKIM1; k=rsa; p=${rsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`]]
}

/** A filter that fails a message whose text says so, for the refusal path. */
const boom = definePlugin({
  name: 'boom',
  hooks: {
    body_filter(_ctx, bytes) {
      if (Buffer.from(bytes).includes('BOOM')) throw new Error('filter crashed')
    },
  },
})

describe('body filters on JMAP EmailSubmission (webmail, MCP)', () => {
  let s: Started
  const queue = memoryQueue()
  before(async () => {
    s = await start(
      {
        services: ['store', 'smtp', 'jmap'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        jmap: { main: { allow_insecure: true } },
        plugins: ['boom', 'footer'],
        footer: { main: { text: 'Sent from Local', html: '<p>Sent from Local</p>' } },
      },
      {
        plugins: [boom],
        queue,
        services: [
          { ref: directoryServiceRef, impl: directory },
          { ref: dkimKeyStoreRef, impl: keys },
        ],
      },
    )
  })
  after(() => s?.stop())

  const jmap = async (methodCalls: unknown[]): Promise<Json[]> => {
    const res = await fetch(`http://127.0.0.1:${s.http}/jmap/api`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ using: USING, methodCalls }),
    })
    assert.equal(res.status, 200)
    return ((await res.json()) as { methodResponses: [string, Json, string][] }).methodResponses.map((r) => r[1])
  }

  /** Composes in Drafts and submits as the webmail does, moving the draft to Sent on success. */
  async function submit(text: string) {
    const boxes: Json[] = (await jmap([['Mailbox/get', { accountId: A, ids: null }, 'm']]))[0].list
    const role = (r: string) => boxes.find((m) => m.role === r)?.id as string
    const identity = (await jmap([['Identity/get', { accountId: A }, 'i']]))[0].list[0].id
    const before = queue.items.size
    const [email, submission] = await jmap([
      [
        'Email/set',
        {
          accountId: A,
          create: {
            d: {
              mailboxIds: { [role('drafts')]: true },
              keywords: { $draft: true },
              from: [{ email: 'alice@local.test' }],
              to: [{ email: 'bob@far.test' }],
              bcc: [{ email: 'carol@far.test' }],
              subject: 'with a footer',
              textBody: [{ partId: 't', type: 'text/plain' }],
              htmlBody: [{ partId: 'h', type: 'text/html' }],
              bodyValues: { t: { value: text }, h: { value: `<html><body><p>${text}</p></body></html>` } },
            },
          },
        },
        'e',
      ],
      [
        'EmailSubmission/set',
        {
          accountId: A,
          create: { send: { identityId: identity, emailId: '#d' } },
          onSuccessUpdateEmail: {
            '#send': {
              'keywords/$draft': null,
              [`mailboxIds/${role('drafts')}`]: null,
              [`mailboxIds/${role('sent')}`]: true,
            },
          },
        },
        's',
      ],
    ])
    const queued = [...queue.items.values()].slice(before).map((q) => q.body)
    return { id: email?.created?.d?.id as string, submission: submission as Json, queued, sent: role('sent') }
  }

  it('sends the message with the footer in its text and html, once', async () => {
    const { submission, queued } = await submit('Hello Bob')
    assert.ok(submission.created?.send, JSON.stringify(submission))
    assert.equal(queued.length, 1)
    const out = queued[0] as Buffer
    const tree = await treeOf(out)
    assert.equal(await decoded(tree, '1'), 'Hello Bob\r\n\r\nSent from Local')
    assert.match(await decoded(tree, '2'), /<p>Hello Bob<\/p><p>Sent from Local<\/p><\/body>/)
    assert.equal(out.toString().match(/^X-Haraka-Footer: /gm)?.length, 1)
    assert.doesNotMatch(out.toString(), /^Bcc:/im)
  })

  it('DKIM-signs the copy sent for its From domain, after the footer', async () => {
    const { queued } = await submit('Hello signed')
    const out = queued[0] as Buffer
    assert.match(out.toString(), /Sent from Local/)
    const { results } = await dkimVerify(out, { resolver })
    assert.deepEqual(
      results.map((r) => `${r.signingDomain}:${r.status.result}`),
      ['local.test:pass'],
    )
  })

  it('files the message in Sent as written: the footer is only on the copy sent', async () => {
    const { id, sent } = await submit('Hello again')
    const [got] = await jmap([
      [
        'Email/get',
        { accountId: A, ids: [id], properties: ['mailboxIds', 'bodyValues', 'textBody'], fetchAllBodyValues: true },
        'g',
      ],
    ])
    const email = got.list[0]
    assert.deepEqual(Object.keys(email.mailboxIds), [sent])
    const text = Object.values(email.bodyValues as Record<string, { value: string }>).map((v) => v.value)
    assert.ok(text.every((v) => !v.includes('Sent from Local')))
  })

  it('does not send a message a filter fails on', async () => {
    const { submission, queued } = await submit('BOOM')
    assert.equal(submission.notCreated?.send?.type, 'forbiddenToSend', JSON.stringify(submission))
    assert.equal(queued.length, 0)
  })
})
