import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { QueueId, SessionId, TenantId, TransactionId } from '@haraka/core'
import { dsnEvents, endedEvents, eventId, fblEvents, localEvents, queuedEvents } from '../src/index.ts'
import { item } from './support/index.ts'

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0, 5)

test('queued: one event per recipient, local items too', () => {
  const remote = item(
    {
      tenant: 'acme' as never,
      destination: {
        class: 'remote',
        domain: 'example.net',
        transport: 'smtp',
        relay: null,
        lane: 'l1',
        campaign: 'dec',
        pool: 'bulk',
      },
    },
    ['b@example.net', 'c@example.net'],
  )
  const local = item({
    id: 'Q2' as QueueId,
    destination: { class: 'local', domain: 'here', transport: 'store', relay: null },
  })
  const events = queuedEvents({ items: [remote, local], messageId: '<m@x>' }, NOW)
  assert.deepEqual(events[0], {
    v: 1,
    id: eventId('queued', 'Q1', 0, 'b@example.net'),
    time: '2026-12-08T12:00:00.005Z',
    type: 'queued',
    queueId: 'Q1',
    messageId: '<m@x>',
    traceId: 't1',
    tenant: 'acme',
    sender: 'a@example.org',
    recipient: 'b@example.net',
    attempt: 0,
    destination: { domain: 'example.net', class: 'remote', mx: null, ip: null, site: null },
    source: null,
    lane: 'l1',
    campaign: 'dec',
    pool: 'bulk',
    reply: null,
  })
  assert.deepEqual(
    events.map((e) => [e.recipient, e.destination.class]),
    [
      ['b@example.net', 'remote'],
      ['c@example.net', 'remote'],
      ['b@example.net', 'local'],
    ],
  )
})

test('local: the outbound event shape, with the mailbox of the copy and the recipient domain', () => {
  const lmtp = item({ destination: { class: 'local', domain: 'lmtp', transport: 'lmtp-in', relay: null } })
  const [stored, forwarded] = localEvents(
    {
      type: 'delivered',
      item: lmtp,
      attempt: 1,
      messageId: '<m@x>',
      recipients: [
        {
          address: 'b@here.test',
          reply: { code: 250, enhanced: '2.0.0', lines: ['Delivered to the mail store'] },
          account: 'acc1',
          mailbox: 'INBOX',
        },
        {
          address: 'c@here.test',
          reply: { code: 250, enhanced: '2.0.0', lines: ['Forwarded'] },
          account: null,
          mailbox: null,
        },
      ],
    },
    NOW,
  )
  assert.deepEqual(stored, {
    v: 1,
    id: eventId('delivered', 'Q1', 1, 'b@here.test'),
    time: '2026-12-08T12:00:00.005Z',
    type: 'delivered',
    queueId: 'Q1',
    messageId: '<m@x>',
    traceId: 't1',
    tenant: null,
    sender: 'a@example.org',
    recipient: 'b@here.test',
    attempt: 1,
    destination: { domain: 'here.test', class: 'local', mx: null, ip: null, site: null },
    source: null,
    campaign: null,
    pool: null,
    lane: null,
    reply: { code: 250, enhanced: '2.0.0', text: 'Delivered to the mail store' },
    local: { account: 'acc1', mailbox: 'INBOX' },
  })
  assert.deepEqual(forwarded?.local, { account: null, mailbox: null })
  const [deferred] = localEvents(
    {
      type: 'deferred',
      item: lmtp,
      attempt: 2,
      messageId: null,
      recipients: [{ address: 'b@here.test', reply: { code: 451, lines: ['busy'] }, account: null, mailbox: null }],
      nextAttemptAt: NOW + 60_000,
    },
    NOW,
  )
  assert.deepEqual(
    [deferred?.type, deferred?.id, deferred?.nextAttempt],
    ['deferred', eventId('deferred', 'Q1', 2, 'b@here.test'), '2026-12-08T12:01:00.005Z'],
  )
})

test('ended: reply, host, site, source, pool, the next attempt and the bounce category; the reply text is capped', () => {
  const [deferred] = endedEvents(
    'deferred',
    {
      item: item({
        mailFrom: { ...item().mailFrom, address: '' },
        destination: { ...item().destination, campaign: 'dec', pool: 'bound' },
      }),
      attempt: 2,
      messageId: null,
      recipients: [
        {
          address: 'b@example.net',
          reply: { code: 451, enhanced: '4.7.1', lines: ['slow', 'down'] },
          host: 'mx.example.net',
          category: 'rate_limit',
        },
      ],
      ip: '192.0.2.7',
      site: 'site:google',
      source: 'ip1',
      pool: 'warm',
      nextAttemptAt: NOW + 60_000,
    },
    NOW,
  )
  assert.deepEqual(
    [
      deferred?.sender,
      deferred?.attempt,
      deferred?.reply,
      deferred?.destination,
      deferred?.source,
      deferred?.campaign,
      deferred?.pool,
      deferred?.nextAttempt,
      deferred?.category,
    ],
    [
      '',
      2,
      { code: 451, enhanced: '4.7.1', text: 'slow down' },
      { domain: 'example.net', class: 'remote', mx: 'mx.example.net', ip: '192.0.2.7', site: 'site:google' },
      'ip1',
      'dec',
      'warm',
      '2026-12-08T12:01:00.005Z',
      'rate_limit',
    ],
  )
  const [bounced] = endedEvents(
    'bounced',
    {
      // queued by bulk-inject before campaign and pool were fields; no shaping: the item's own pool
      item: item({ notes: { bulk_inject: { token: 't', campaign: 'old', pool: 'bulk' } } }),
      attempt: 1,
      messageId: '<m@x>',
      recipients: [{ address: 'b@example.net', reply: { code: 550, lines: ['x'.repeat(10_000)] }, host: null }],
      ip: '192.0.2.7',
      site: null,
      source: null,
      pool: null,
    },
    NOW,
  )
  assert.deepEqual([bounced?.campaign, bounced?.pool], ['old', 'bulk'])
  assert.equal(bounced?.reply?.text.length, 4096)
  assert.equal(bounced?.reply?.enhanced, null)
  assert.deepEqual([bounced?.destination.mx, bounced?.destination.ip], [null, null])
  assert.equal('nextAttempt' in (bounced as object), false)
  assert.equal('category' in (bounced as object), false)
})

test('ids: the same event always has the same id; any difference gives another', () => {
  const ended = (attempt: number, address = 'b@example.net') =>
    endedEvents(
      'delivered',
      {
        item: item(),
        attempt,
        messageId: null,
        recipients: [{ address, reply: { code: 250, lines: ['ok'] }, host: 'mx' }],
        ip: null,
        site: null,
        source: null,
        pool: null,
      },
      NOW,
    )[0]?.id
  assert.equal(ended(1), ended(1))
  assert.match(ended(1) as string, /^[0-9a-f]{32}$/)
  assert.notEqual(ended(1), ended(2))
  assert.notEqual(ended(1), ended(1, 'c@example.net'))
  assert.notEqual(eventId('delivered', 'Q1', 1, 'b'), eventId('bounced', 'Q1', 1, 'b'))
})

test('dsn: one event per reported recipient, with the action and the DSN queue id', () => {
  const original = item({ attempts: 2 })
  const events = dsnEvents(
    {
      item: original,
      action: 'failed',
      recipients: ['b@example.net'],
      messageId: '<m@x>',
      queued: [item({ id: 'D1' as QueueId })],
    },
    NOW,
  )
  assert.deepEqual(
    events.map((e) => [e.type, e.recipient, e.attempt, e.dsn, e.reply]),
    [['dsn', 'b@example.net', 3, { action: 'failed', queueId: 'D1' }, null]],
  )
  const again = dsnEvents(
    { item: item({ attempts: 5 }), action: 'failed', recipients: ['b@example.net'], messageId: null, queued: [] },
    NOW,
  )
  assert.equal(again[0]?.id, events[0]?.id)
  assert.equal(again[0]?.dsn?.queueId, '')
})

test('fbl: one event per complaining recipient, traced to the transaction that sent the reported message', () => {
  const report = {
    feedbackType: 'abuse',
    userAgent: 'ReceiverMail-Feedback/2.0',
    arrivalDate: 'Mon, 07 Dec 2026 10:00:01 +0000',
    reportingMta: 'dns; mta1.receiver.example',
    sourceIp: '198.51.100.25',
    originalMailFrom: 'news@sender.example',
    recipients: ['jane@receiver.example', 'joe@receiver.example'],
    messageId: 'offer-42@sender.example',
    txn: '6F0C2A3E-1B7D-4C55-9A10-2E8B3C4D5E6F.1',
  }
  const m = { report, tenant: 'acme' as TenantId, session: 'S' as SessionId, txn: 'S.1' as TransactionId }
  const events = fblEvents(m, NOW)
  assert.deepEqual(events[0], {
    v: 1,
    id: eventId('fbl', report.txn, 0, 'jane@receiver.example', 'S.1'),
    time: new Date(NOW).toISOString(),
    type: 'fbl',
    queueId: report.txn,
    messageId: 'offer-42@sender.example',
    traceId: '6f0c2a3e1b7d4c559a102e8b3c4d5e6f',
    tenant: 'acme',
    sender: 'news@sender.example',
    recipient: 'jane@receiver.example',
    attempt: 0,
    destination: { domain: 'receiver.example', class: 'remote', mx: null, ip: null, site: null },
    source: null,
    lane: null,
    campaign: null,
    pool: null,
    reply: null,
    fbl: {
      feedbackType: 'abuse',
      userAgent: 'ReceiverMail-Feedback/2.0',
      arrivalDate: 'Mon, 07 Dec 2026 10:00:01 +0000',
      reportingMta: 'dns; mta1.receiver.example',
      sourceIp: '198.51.100.25',
    },
  })
  assert.equal(events[1]?.recipient, 'joe@receiver.example')
  assert.notEqual(events[0]?.id, events[1]?.id)
  // a redacted report with nothing of ours is still one event
  const bare = fblEvents(
    { ...m, tenant: null, report: { ...report, recipients: [], txn: null, originalMailFrom: null, messageId: null } },
    NOW,
  )
  assert.deepEqual(
    bare.map((e) => [e.recipient, e.queueId, e.traceId, e.sender, e.destination.domain, e.tenant]),
    [['', '', '', '', '', null]],
  )
})

test('an exported line keeps its bytes: field order and id', () => {
  const it = item({
    destination: { class: 'remote', domain: 'example.net', transport: 'smtp', relay: null, campaign: 'dec' },
  })
  const [queued] = queuedEvents({ items: [it], messageId: '<m@x>' }, NOW)
  const [deferred] = endedEvents(
    'deferred',
    {
      item: it,
      attempt: 1,
      messageId: '<m@x>',
      ip: '192.0.2.1',
      site: 'mx:example.net',
      source: null,
      pool: null,
      nextAttemptAt: NOW + 60_000,
      recipients: [
        {
          address: 'b@example.net',
          reply: { code: 451, enhanced: '4.7.1', lines: ['later'] },
          host: 'mx',
          category: 'greylist',
        },
      ],
    },
    NOW,
  )
  assert.equal(
    JSON.stringify(queued),
    '{"v":1,"time":"2026-12-08T12:00:00.005Z","queueId":"Q1","messageId":"<m@x>","traceId":"t1","tenant":null,"sender":"a@example.org","lane":null,"campaign":"dec","pool":null,"id":"a94906d04e9b43788e354934343b8953","type":"queued","recipient":"b@example.net","attempt":0,"destination":{"domain":"example.net","class":"remote","mx":null,"ip":null,"site":null},"source":null,"reply":null}',
  )
  assert.equal(
    JSON.stringify(deferred),
    '{"v":1,"time":"2026-12-08T12:00:00.005Z","queueId":"Q1","messageId":"<m@x>","traceId":"t1","tenant":null,"sender":"a@example.org","lane":null,"campaign":"dec","pool":null,"id":"4ae7f1d43fd1e8d5477e77bc2ee12d21","type":"deferred","recipient":"b@example.net","attempt":1,"destination":{"domain":"example.net","class":"remote","mx":"mx","ip":"192.0.2.1","site":"mx:example.net"},"source":null,"reply":{"code":451,"enhanced":"4.7.1","text":"later"},"nextAttempt":"2026-12-08T12:01:00.005Z","category":"greylist"}',
  )
})
