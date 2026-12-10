import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { TenantId } from '@haraka/core'
import type { QueueStore } from '@haraka/queue'
import { assertLogIds } from '../../../tools/log-ids/index.ts'
import { type Harness, harness, SETTINGS, structured, TOKEN_A, TOKEN_B } from './support.ts'

type Rcpt = { email: string; status: string; queue_id?: string; reason?: string; error?: string }
const rcpts = (body: Record<string, unknown>) => body.recipients as Rcpt[]

describe('POST /api/v1/inject', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('queues one rendered, signed copy per recipient with the tenant, campaign and pool', async () => {
    const res = await h.post(structured({ campaign: 'dec-promo', pool: 'bulk' }))
    assert.equal(res.status, 200)
    assert.equal(res.body.queued, 2)
    const [ann, bob] = rcpts(res.body)
    assert.equal(ann?.status, 'queued')
    const a = await h.item(ann?.queue_id as string)
    assert.equal(a.item.tenant, 'acme')
    assert.equal(a.item.mailFrom.address, 'bounces@acme.example')
    assert.deepEqual(
      a.item.rcpts.map((r) => r.address.address),
      ['ann@dest.example'],
    )
    assert.equal(a.item.destination.campaign, 'dec-promo')
    assert.equal(a.item.destination.pool, 'bulk')
    assert.equal(a.item.destination.tenant, 'acme')
    assert.deepEqual(a.item.notes, { bulk_inject: { token: 'acme' } })
    assert.equal(a.item.origin.auth?.credential, 'token')
    assert.equal(a.item.origin.remoteIp, '192.0.2.1')
    assert.equal(a.item.traceId, res.body.trace_id)
    assert.match(
      a.message,
      /^DKIM-Signature: v=1; d=acme\.example; b=test\r\nFrom: Acme News <news@acme\.example>\r\nTo: ann@dest\.example\r\n/,
    )
    assert.match(a.message, /\r\nSubject: Hello Ann\r\n/)
    assert.match(a.message, /Message-ID: <[^@]+@acme\.example>/)
    assert.match(a.message, /Hi Ann, your code is A1\./)
    const b = await h.item(bob?.queue_id as string)
    // HTML-escaped in the HTML part only
    assert.match(b.message, /Subject: Hello Bob <b>\r\n/)
    assert.match(b.message, /Hi Bob <b>, your code is B2\./)
    assert.match(b.message, /<p>Hi Bob &lt;b&gt;<\/p>/)
    assert.match(b.message, /Content-Type: multipart\/alternative/)
  })

  it('merges request substitutions under each recipient’s own', async () => {
    const res = await h.post(
      structured({
        substitutions: { first: 'Friend', code: 'shared' },
        recipients: [{ email: 'c@dest.example', name: 'Cé', substitutions: { code: 'own' } }],
      }),
    )
    const { message } = await h.item(rcpts(res.body)[0]?.queue_id as string)
    assert.match(message, /To: =\?UTF-8\?B\?Q8Op\?= <c@dest\.example>/)
    assert.match(message, /Hi Friend, your code is own\./)
  })

  it('takes template_dialect static as literal text', async () => {
    const res = await h.post(structured({ template_dialect: 'static' }))
    const { message } = await h.item(rcpts(res.body)[0]?.queue_id as string)
    assert.match(message, /Subject: Hello \{\{first\}\}/)
  })

  it('reports invalid and duplicate recipients and queues the rest', async () => {
    const res = await h.post(
      structured({
        recipients: ['ok@dest.example', 'not an address', 'OK@dest.example', 'ü@dest.example', { email: 'x@' }],
      }),
    )
    assert.equal(res.status, 200)
    assert.deepEqual(
      rcpts(res.body).map((r) => r.status),
      ['queued', 'invalid', 'invalid', 'invalid', 'invalid'],
    )
    assert.equal(rcpts(res.body)[2]?.error, 'duplicate recipient')
    assert.equal(res.body.invalid, 4)
  })

  it('adds RFC 8058 List-Unsubscribe headers from a URL template', async () => {
    const res = await h.post(
      structured({
        unsubscribe: { url: 'https://acme.example/u?c={{code}}' },
        recipients: [{ email: 'u@dest.example', substitutions: { code: 'Z9' } }],
      }),
    )
    const { message } = await h.item(rcpts(res.body)[0]?.queue_id as string)
    assert.match(
      message,
      /\r\nList-Unsubscribe: <https:\/\/acme\.example\/u\?c=Z9>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n/,
    )
  })

  it('refuses an unsubscribe URL that is not https, per recipient', async () => {
    const res = await h.post(
      structured({
        unsubscribe: { url: '{{u}}' },
        recipients: [
          { email: 'h@dest.example', substitutions: { u: 'http://acme.example/u' } },
          { email: 'i@dest.example', substitutions: { u: 'https://acme.example/u>, <mailto:x@evil.example' } },
          { email: 'j@dest.example', substitutions: { u: 'not a url' } },
        ],
      }),
    )
    assert.deepEqual(
      rcpts(res.body).map((r) => r.status),
      ['invalid', 'invalid', 'invalid'],
    )
  })

  it('uses the suppression list’s one-click URL with unsubscribe.builtin', async () => {
    const res = await h.post(structured({ unsubscribe: { builtin: true }, recipients: ['v@dest.example'] }))
    const { message } = await h.item(rcpts(res.body)[0]?.queue_id as string)
    assert.match(message, /List-Unsubscribe: <https:\/\/mx\.example\/unsubscribe\/acme\/v%40dest\.example>/)
  })

  it('builds attachments, and refuses one that is not base64', async () => {
    const attachments = [
      { filename: 'a.txt', content_type: 'text/plain', content: Buffer.from('attached').toString('base64') },
      { filename: 'logo.png', content_type: 'image/png', content: 'iVBORw0K', content_id: 'logo@acme' },
    ]
    const base = structured()
    const res = await h.post({ ...base, recipients: ['att@dest.example'], content: { ...base.content, attachments } })
    const { message } = await h.item(rcpts(res.body)[0]?.queue_id as string)
    assert.match(message, /Content-Type: multipart\/mixed/)
    assert.match(message, /Content-Disposition: attachment; filename="a\.txt"\r\n\r\nYXR0YWNoZWQ=/)
    assert.match(message, /Content-Disposition: inline; filename="logo\.png"\r\nContent-ID: <logo@acme>/)
    const bad = await h.post({
      ...base,
      content: { ...base.content, attachments: [{ filename: 'x', content: '***' }] },
    })
    assert.equal(bad.status, 400)
  })

  it('takes a raw message as a template and checks its From', async () => {
    const raw = 'From: News <news@acme.example>\nTo: {{email}}\nSubject: Raw {{first}}\n\nHello {{first}} — ünïcode\n'
    const res = await h.post({
      envelope_from: 'bounces@acme.example',
      content: { raw },
      recipients: [{ email: 'r@dest.example', substitutions: { first: 'Rae', email: 'r@dest.example' } }],
    })
    const { item, message } = await h.item(rcpts(res.body)[0]?.queue_id as string)
    assert.match(
      message,
      /^DKIM-Signature: v=1; d=acme\.example; b=test\r\nDate: .+\r\nMessage-ID: <.+@acme\.example>\r\nFrom: News/,
    )
    assert.match(message, /Subject: Raw Rae\r\n\r\nHello Rae — ünïcode\r\n$/)
    assert.deepEqual(item.mailParams, { BODY: '8BITMIME' })

    const spoof = await h.post({
      envelope_from: 'bounces@acme.example',
      content: { raw: 'From: {{from}}\r\nSubject: x\r\n\r\nbody' },
      recipients: [
        { email: 's@dest.example', substitutions: { from: 'ceo@beta.example' } },
        { email: 't@dest.example', substitutions: { from: 'Us <us@acme.example>, them@beta.example' } },
        { email: 'u@dest.example', substitutions: { from: 'Group: a@acme.example;' } },
        { email: 'w@dest.example', substitutions: { from: '' } },
      ],
    })
    assert.deepEqual(
      rcpts(spoof.body).map((r) => r.status),
      ['invalid', 'invalid', 'invalid', 'invalid'],
    )
    assert.match(rcpts(spoof.body)[0]?.error as string, /ceo@beta\.example: not a domain of this token/)
  })

  it('refuses raw messages it cannot use', async () => {
    const send = (raw: string, extra = {}) =>
      h.post({ envelope_from: 'b@acme.example', content: { raw }, recipients: ['q@dest.example'], ...extra })
    for (const raw of [
      'From: a@acme.example\r\nSubject: no body separator',
      'From: a@acme.example\r\nFrom: b@acme.example\r\n\r\ntwo From fields',
      'Subject: no From\r\n\r\nbody',
      'From: a@acme.example\r\nbad header line\r\n\r\nbody',
    ]) {
      const res = await send(raw)
      assert.equal(rcpts(res.body)[0]?.status, 'invalid', raw)
    }
    const listed = await send('From: a@acme.example\r\nList-Unsubscribe: <https://x>\r\n\r\nb', {
      unsubscribe: { url: 'https://acme.example/u' },
    })
    assert.match(rcpts(listed.body)[0]?.error as string, /already has List-Unsubscribe/)
  })

  it('never lets a substitution add a header line', async () => {
    const res = await h.post(
      structured({
        content: { from: 'n@acme.example', subject: '{{s}}', text: 'x', headers: { 'X-Campaign': '{{c}}' } },
        recipients: [
          { email: 'h1@dest.example', substitutions: { s: 'hi\r\nBcc: victim@evil.example', c: 'ok' } },
          { email: 'h2@dest.example', substitutions: { s: 'ok', c: 'x\nBcc: victim@evil.example' } },
          { email: 'h3@dest.example', substitutions: { s: 'ok', c: 'fine' } },
        ],
      }),
    )
    assert.deepEqual(
      rcpts(res.body).map((r) => r.status),
      ['invalid', 'invalid', 'queued'],
    )
    const { message } = await h.item(rcpts(res.body)[2]?.queue_id as string)
    assert.match(message, /\r\nX-Campaign: fine\r\n/)
  })

  it('refuses reserved and malformed header names and control characters in names', async () => {
    const base = structured()
    for (const content of [
      { ...base.content, headers: { Bcc: 'x@evil.example' } },
      { ...base.content, headers: { 'Bad Name': 'x' } },
      { ...base.content, from: { email: 'news@acme.example', name: 'a\r\nBcc: x@evil.example' } },
      { ...base.content, reply_to: 'not an address' },
      { ...base.content, text: undefined, html: undefined },
    ]) {
      const res = await h.post({ ...base, content })
      assert.equal(res.status, 400, JSON.stringify(content))
    }
  })
})

describe('inject: tokens and tenants', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('wants a configured bearer token', async () => {
    for (const token of [null, 'wrong-token', `${TOKEN_A}x`]) {
      const res = await h.post(structured(), { token })
      assert.equal(res.status, 401)
      assert.equal(res.headers.get('www-authenticate'), 'Bearer')
    }
  })

  it('lets a token of tenant A send as A’s directory domains and its listed ones, never as B’s', async () => {
    const as = (from: string, envelope = from, token = TOKEN_A) =>
      h.post(
        {
          ...structured({ envelope_from: envelope, recipients: ['z@dest.example'] }),
          content: { ...structured().content, from },
        },
        { token },
      )
    assert.equal((await as('n@acme.example')).status, 200)
    assert.equal((await as('n@mail.acme.example')).status, 200)
    assert.equal((await as('n@news.example')).status, 200)
    assert.equal((await as('n@sub.news.example')).status, 200)
    for (const [from, envelope] of [
      ['ceo@beta.example', 'b@acme.example'],
      ['n@acme.example', 'bounces@beta.example'],
      ['n@x.beta.example', 'b@acme.example'],
      ['n@local.example', 'b@acme.example'],
      ['n@unknown.example', 'b@acme.example'],
      ['n@evilnews.example', 'b@acme.example'],
    ] as const) {
      const res = await as(from, envelope)
      assert.equal(res.status, 403, from)
      assert.match(res.body.error as string, /not a domain of this token/)
    }
    assert.equal((await as('n@beta.example', 'b@beta.example', TOKEN_B)).status, 200)
    assert.equal((await as('n@acme.example', 'b@acme.example', TOKEN_B)).status, 403)
  })

  it('never lets the message itself name a pool: only the token-checked pool field does', async () => {
    const base = structured()
    for (const name of ['X-Haraka-Pool', 'x-haraka-pool']) {
      const res = await h.post({ ...base, content: { ...base.content, headers: { [name]: 'premium' } } })
      assert.equal(res.status, 400, name)
    }
    h.settings = { ...SETTINGS, poolHeader: 'X-Egress' }
    const custom = await h.post({ ...base, content: { ...base.content, headers: { 'x-egress': 'premium' } } })
    h.settings = SETTINGS
    assert.equal(custom.status, 400)
    const raw = await h.post({
      envelope_from: 'b@acme.example',
      content: { raw: 'From: a@acme.example\r\n{{h}}: premium\r\n\r\nbody' },
      recipients: [{ email: 'p@dest.example', substitutions: { h: 'X-Haraka-Pool' } }],
    })
    assert.match(rcpts(raw.body)[0]?.error as string, /may not carry x-haraka-pool/)
  })

  it('lets a token name only its own pools', async () => {
    assert.equal((await h.post(structured({ pool: 'warm' }))).status, 200)
    const res = await h.post(structured({ pool: 'premium' }))
    assert.equal(res.status, 403)
    assert.equal((await h.post(structured({ pool: 'bad pool!' }))).status, 400)
    h.settings = { ...SETTINGS, poolHeader: null }
    const named = await h.post(structured({ pool: 'bulk' }))
    h.settings = SETTINGS
    assert.equal(named.status, 200)
    const { item, message } = await h.item(rcpts(named.body)[0]?.queue_id as string)
    assert.equal(item.destination.pool, 'bulk')
    assert.doesNotMatch(message, /X-Haraka-Pool/i)
  })

  it('checks suppression per tenant: address and domain entries, reported and not queued', async () => {
    await h.suppression.add({
      tenant: 'acme' as TenantId,
      target: 'Gone@dest.example',
      reason: 'bounce',
      source: 'bounce',
    })
    await h.suppression.add({
      tenant: 'acme' as TenantId,
      target: 'blocked.example',
      reason: 'complaint',
      source: 'fbl',
    })
    await h.suppression.add({
      tenant: 'beta' as TenantId,
      target: 'keep@dest.example',
      reason: 'manual',
      source: 'admin',
    })
    const before = (await h.queue.stats()).items
    const res = await h.post(
      structured({ recipients: ['gone@DEST.example', 'any@blocked.example', 'keep@dest.example'] }),
    )
    assert.deepEqual(rcpts(res.body), [
      { email: 'gone@DEST.example', status: 'suppressed', reason: 'bounce' },
      { email: 'any@blocked.example', status: 'suppressed', reason: 'complaint' },
      { email: 'keep@dest.example', status: 'queued', queue_id: rcpts(res.body)[2]?.queue_id },
    ])
    assert.equal(res.body.suppressed, 2)
    assert.equal((await h.queue.stats()).items, before + 1)
  })

  it('writes its log lines with a scope marker', () => assertLogIds(h.capture))
})

describe('inject: idempotency', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('answers a repeat of a key with the first response and queues nothing again', async () => {
    const body = structured({ idempotency_key: 'order-1' })
    const first = await h.post(body)
    const total = (await h.queue.stats()).items
    const again = await h.post(body)
    assert.equal(again.status, 200)
    assert.equal(again.headers.get('idempotent-replayed'), 'true')
    assert.deepEqual(again.body, first.body)
    assert.equal((await h.queue.stats()).items, total)
  })

  it('takes the key from the Idempotency-Key header too', async () => {
    const first = await h.post(structured(), { headers: { 'idempotency-key': 'hdr-1' } })
    const again = await h.post(structured({ idempotency_key: 'hdr-1' }), { headers: { 'idempotency-key': 'hdr-1' } })
    assert.equal(again.status, 422, 'a different body')
    const same = await h.post(structured(), { headers: { 'idempotency-key': 'hdr-1' } })
    assert.deepEqual(same.body, first.body)
    const mismatch = await h.post(structured({ idempotency_key: 'a' }), { headers: { 'idempotency-key': 'b' } })
    assert.equal(mismatch.status, 400)
  })

  it('refuses a key reused with a different request', async () => {
    await h.post(structured({ idempotency_key: 'order-2' }))
    const res = await h.post(structured({ idempotency_key: 'order-2', campaign: 'other' }))
    assert.equal(res.status, 422)
  })

  it('answers 409 while the first request with a key still runs', async () => {
    const body = structured({ idempotency_key: 'order-3' })
    const [a, b] = await Promise.all([h.post(body), h.post(body)])
    assert.deepEqual([a.status, b.status].sort(), [200, 409])
  })

  it('keeps keys per token', async () => {
    const a = await h.post(structured({ idempotency_key: 'shared' }))
    const b = await h.post(
      {
        ...structured({ idempotency_key: 'shared', envelope_from: 'b@beta.example', recipients: ['k@dest.example'] }),
        content: { ...structured().content, from: 'n@beta.example' },
      },
      { token: TOKEN_B },
    )
    assert.equal(b.status, 200)
    assert.notEqual(b.body.trace_id, a.body.trace_id)
  })
})

describe('inject: bounds', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('refuses more recipients than max_recipients', async () => {
    const res = await h.post(structured({ recipients: Array.from({ length: 11 }, (_, i) => `r${i}@dest.example`) }))
    assert.equal(res.status, 400)
    assert.match(res.body.error as string, /at most 10 recipients/)
  })

  it('limits recipients per minute per token, shared by its requests', async () => {
    const beta = (key?: string) =>
      h.post(
        {
          ...structured({ envelope_from: 'b@beta.example', recipients: ['1@dest.example', '2@dest.example'] }),
          content: { ...structured().content, from: 'n@beta.example' },
          ...(key && { idempotency_key: key }),
        },
        { token: TOKEN_B },
      )
    assert.equal((await beta()).status, 200)
    const over = await beta('k1')
    assert.equal(over.status, 429)
    assert.ok(Number(over.headers.get('retry-after')) > 0)
    // the refused request gave its key up: a retry is refused for the rate again, not as a duplicate
    assert.equal((await beta('k1')).status, 429)
    // token A has its own budget
    assert.equal((await h.post(structured())).status, 200)
  })

  it('stops a message past max_message_size and a template past its iteration and depth limits', async () => {
    h.settings = { ...SETTINGS, maxMessageSize: 2000 }
    const res = await h.post(
      structured({
        content: { from: 'n@acme.example', subject: 's', text: '{{body}}{{#each list}}x{{/each}}' },
        recipients: [
          { email: 'big@dest.example', substitutions: { body: 'x'.repeat(3000) } },
          { email: 'edge@dest.example', substitutions: { body: 'x'.repeat(1900) } },
          { email: 'loop@dest.example', substitutions: { list: Array(101).fill(1) } },
          { email: 'fine@dest.example', substitutions: { body: 'small' } },
        ],
      }),
    )
    h.settings = SETTINGS
    assert.deepEqual(
      rcpts(res.body).map((r) => [r.status, r.error]),
      [
        ['invalid', 'output over 2000 characters'],
        ['invalid', 'message over 2000 bytes'],
        ['invalid', 'more than 100 iterations'],
        ['queued', undefined],
      ],
    )
    const deep = await h.post(
      structured({
        content: { from: 'n@acme.example', subject: `${'{{#if a}}'.repeat(9)}${'{{/if}}'.repeat(9)}`, text: 'x' },
      }),
    )
    assert.equal(deep.status, 400)
    assert.match(deep.body.error as string, /deeper than 8/)
  })

  it('answers 400 to a body that is not a valid request', async () => {
    for (const [body, error] of [
      ['not json', /not JSON/],
      ['[]', /JSON object/],
      [JSON.stringify({ ...structured(), extra: 1 }), /unknown field "extra"/],
      [JSON.stringify(structured({ recipients: [] })), /non-empty list/],
      [JSON.stringify(structured({ recipients: [42] })), /recipients\[0\]/],
      [JSON.stringify(structured({ envelope_from: 'nope' })), /envelope_from/],
      [JSON.stringify(structured({ template_dialect: 'liquid' })), /template_dialect/],
      [JSON.stringify(structured({ idempotency_key: 'has space' })), /idempotency_key/],
      [JSON.stringify(structured({ unsubscribe: { url: 'https://x', builtin: true } })), /unsubscribe/],
      [JSON.stringify(structured({ campaign: '' })), /campaign/],
      [
        JSON.stringify(structured({ content: { from: 'n@acme.example', subject: '{{helper x}}', text: 'x' } })),
        /helpers/,
      ],
    ] as const) {
      const res = await h.post(null, { raw: body })
      assert.equal(res.status, 400, body)
      assert.match(res.body.error as string, error)
    }
  })

  it('answers 404, 405 and 503 where it should', async () => {
    const auth = { authorization: `Bearer ${TOKEN_A}` }
    assert.equal(
      (await h.handle(new Request('http://mx.example/api/v1/inject/x', { method: 'POST', headers: auth }))).status,
      404,
    )
    const get = await h.handle(new Request('http://mx.example/api/v1/inject/', { headers: auth }))
    assert.equal(get.status, 405)
    assert.equal(get.headers.get('allow'), 'POST')
    const h2 = await harness({ queue: () => undefined })
    try {
      assert.equal((await h2.post(structured())).status, 503)
    } finally {
      await h2.close()
    }
  })
})

describe('inject: batches', () => {
  it('queues a large request in batches of about 1 MiB of messages', async () => {
    let h: Harness | null = null
    const batches: number[] = []
    h = await harness({
      queue: () =>
        new Proxy(h?.queue as QueueStore, {
          get(target, prop, receiver) {
            if (prop !== 'enqueueMany') return Reflect.get(target, prop, receiver)
            return (async (reqs, signal) => {
              batches.push(reqs.length)
              return target.enqueueMany(reqs, signal)
            }) as QueueStore['enqueueMany']
          },
        }),
    })
    h.settings = { ...SETTINGS, maxRecipients: 30, rate: 30 }
    try {
      const recipients = Array.from({ length: 30 }, (_, i) => `r${i}@dest.example`)
      const res = await h.post(
        structured({ recipients, content: { ...structured().content, text: 'x'.repeat(40_000) } }),
      )
      assert.equal(res.body.queued, 30)
      assert.deepEqual(batches, [25, 5])
    } finally {
      await h.close()
    }
  })
})

describe('inject: failures while queueing', () => {
  it('gives the idempotency key up when the batch fails before queueing anything', async () => {
    let down = true
    const h = await harness()
    const h2 = await harness({
      suppression: () => ({
        ...h.suppression,
        async check(tenant, addresses) {
          if (down) throw new Error('suppression store down')
          return h.suppression.check(tenant, addresses)
        },
      }),
    })
    try {
      const body = structured({ idempotency_key: 'retry-me' })
      await assert.rejects(h2.post(body), /suppression store down/)
      down = false
      const res = await h2.post(body)
      assert.equal(res.status, 200)
      assert.equal(res.body.queued, 2)
    } finally {
      await h2.close()
      await h.close()
    }
  })

  it('fails every recipient of a batch the queue refused, none queued, and a copy that could not be signed', async () => {
    let h: Harness | null = null
    const failing = {
      queue: () =>
        new Proxy(h?.queue as QueueStore, {
          get(target, prop, receiver) {
            if (prop !== 'enqueueMany') return Reflect.get(target, prop, receiver)
            return (async (reqs, signal) => {
              if (reqs.some((r) => r.rcpts[0]?.address.address === 'q@dest.example')) throw new Error('disk full')
              return target.enqueueMany(reqs, signal)
            }) as QueueStore['enqueueMany']
          },
        }),
      sign: async (_m: Uint8Array, domain: string) => {
        if (domain === 'news.example') throw new Error('key store down')
        return ''
      },
    }
    h = await harness(failing)
    try {
      const res = await h.post(structured({ recipients: ['p@dest.example', 'q@dest.example'] }))
      assert.deepEqual(
        rcpts(res.body).map((r) => [r.status, r.error]),
        [
          ['failed', 'queueing failed; retry this recipient'],
          ['failed', 'queueing failed; retry this recipient'],
        ],
      )
      assert.equal((await h.queue.stats()).items, 0)
      const signing = await h.post({
        ...structured({ recipients: ['p@dest.example'] }),
        content: { ...structured().content, from: 'n@news.example' },
      })
      assert.match(rcpts(signing.body)[0]?.error as string, /building failed/)
      assertLogIds(h.capture)
    } finally {
      await h.close()
    }
  })
})
