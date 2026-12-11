import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import { pushAction, registerPush, vapidKey, verifyPush } from '../../src/webmail/push.ts'

function client(responses: unknown[], caps: Record<string, unknown> = {}, seen: unknown[] = []) {
  return new JmapClient({
    sessionUrl: 'http://x/s',
    fetch: async (url, init) => {
      if (url === 'http://x/s')
        return Response.json({
          capabilities: { 'urn:ietf:params:jmap:core': { maxCallsInRequest: 8 }, ...caps },
          accounts: {},
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
          apiUrl: '/api',
          downloadUrl: '/d',
          uploadUrl: '/u',
          eventSourceUrl: '/e',
          state: '1',
          username: 'u',
        })
      const body = JSON.parse(String(init?.body)) as { methodCalls: [string, Record<string, unknown>, string][] }
      seen.push(body.methodCalls[0])
      return Response.json({
        methodResponses: [[body.methodCalls[0]?.[0], responses.shift(), body.methodCalls[0]?.[2]]],
      })
    },
  })
}

test('vapidKey reads RFC 9749 applicationServerKey', async () => {
  const c = client([], { 'urn:ietf:params:jmap:webpush-vapid': { applicationServerKey: 'BPk' } })
  await c.connect()
  assert.equal(vapidKey(c), 'BPk')
  const none = client([])
  await none.connect()
  assert.equal(vapidKey(none), null)
  const keyless = client([], { 'urn:ietf:params:jmap:webpush-vapid': {} })
  await keyless.connect()
  assert.equal(vapidKey(keyless), null)
})

test('registerPush and verifyPush', async () => {
  const seen: unknown[] = []
  const c = client(
    [
      { created: { p: { id: 'P1' } } },
      { notCreated: { p: { type: 'invalidProperties' } } },
      { notCreated: null },
      { updated: { P1: null } },
      { notUpdated: { P1: { type: 'invalidProperties', description: 'bad code' } } },
      { notUpdated: { P1: { type: 'forbidden' } } },
    ],
    {},
    seen,
  )
  const sub = { endpoint: 'https://push.example/x', keys: { p256dh: 'pk', auth: 'au' } }
  assert.equal(await registerPush(c, sub, 'dev1'), 'P1')
  assert.deepEqual((seen[0] as [string, { create: unknown }])[1].create, {
    p: { deviceClientId: 'dev1', url: 'https://push.example/x', keys: { p256dh: 'pk', auth: 'au' }, types: ['Email'] },
  })
  await assert.rejects(registerPush(c, sub, 'dev1'), /invalidProperties|refused/)
  await assert.rejects(registerPush(c, sub, 'dev1'), /refused the push subscription/)
  await verifyPush(c, 'P1', '123')
  await assert.rejects(verifyPush(c, 'P1', 'x'), /bad code/)
  await assert.rejects(verifyPush(c, 'P1', 'x'), /forbidden/)
})

test('pushAction', () => {
  assert.deepEqual(
    pushAction('{"@type":"PushVerification","pushSubscriptionId":"P1","verificationCode":"c"}', '/webmail/'),
    {
      kind: 'verify',
      id: 'P1',
      code: 'c',
    },
  )
  assert.deepEqual(pushAction('{"@type":"StateChange","changed":{"A":{"Email":"5"}}}', '/webmail/'), {
    kind: 'notify',
    title: 'New mail',
    body: 'You have new messages',
    url: '/webmail/#/',
  })
  assert.equal(pushAction('{"@type":"StateChange","changed":{"A":{"Mailbox":"5"}}}', '/'), null)
  assert.equal(pushAction('{"@type":"StateChange"}', '/'), null)
  assert.equal(pushAction('not json', '/'), null)
  assert.equal(pushAction('7', '/'), null)
  assert.equal(pushAction('{"@type":"PushVerification"}', '/'), null)
})
