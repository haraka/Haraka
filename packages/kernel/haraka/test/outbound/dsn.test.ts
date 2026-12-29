import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decode } from 'libqp'
import type { EnqueueRequest, QueueItem, QueueStore } from '#queue'
import { createLogger } from '#core'
import { buildDsn, envelopeAddress, isUtf8, queueDsn } from '../../src/outbound/index.ts'

const original = Buffer.from('Subject: hi\r\nFrom: <a@src.test>\r\n\r\nthe body\r\n')
const base = {
  reportingMta: 'out.test',
  to: 'a@src.test',
  arrivalAt: Date.UTC(2026, 10, 28, 12, 0, 0),
  now: Date.UTC(2026, 10, 29, 1, 2, 3),
  ret: 'HDRS' as const,
  original,
  boundary: 'BOUND',
  messageId: '<id@out.test>',
}

/** Splits a multipart/report into its parts (headers + body each). */
const parts = (dsn: Buffer) =>
  dsn
    .toString()
    .split(/\r\n--BOUND(?:--)?\r\n/)
    .slice(1, -1)
    .concat([])

describe('buildDsn', () => {
  it('stays 7-bit when a remote reply holds non-ASCII text', () => {
    const dsn = buildDsn({
      ...base,
      recipients: [
        {
          address: 'b@example.test',
          action: 'failed',
          status: '5.1.1',
          remoteMta: 'mx.example.test',
          diagnostic: { code: 550, enhanced: '5.1.1', lines: ['Utilisateur inconnu à cette adresse : réessayez'] },
        },
      ],
    })
    assert.ok(
      Buffer.from(dsn).every((b) => b < 0x80),
      'every byte is ASCII',
    )
  })

  it('shows the U-label of an A-label recipient to people and keeps the A-label in Final-Recipient', () => {
    const dsn = buildDsn({
      ...base,
      recipients: [{ address: 'x@xn--bcher-kva.example', action: 'failed', status: '5.1.1' }],
    })
    const [text, status] = parts(Buffer.from(dsn))
    assert.match(
      decode((text as string).slice((text as string).indexOf('\r\n\r\n') + 4)).toString(),
      /^<x@bücher\.example>: 5\.1\.1$/m,
    )
    assert.match(status as string, /^Final-Recipient: rfc822; x@xn--bcher-kva\.example$/m)
  })

  it('writes an RFC 3464 failure report in an RFC 6522 multipart/report', () => {
    const dsn = Buffer.from(
      buildDsn({
        ...base,
        envid: 'ENV1',
        recipients: [
          {
            address: 'b@example.test',
            orcpt: { type: 'rfc822', address: 'B@example.test' },
            action: 'failed',
            status: '5.1.1',
            remoteMta: 'mx.example.test',
            diagnostic: { code: 550, enhanced: '5.1.1', lines: ['no such user'] },
            lastAttemptAt: base.now,
          },
        ],
      }),
    )
    const text = dsn.toString()
    assert.match(text, /^From: Mail Delivery System <MAILER-DAEMON@out\.test>\r\n/)
    assert.match(text, /\r\nTo: <a@src\.test>\r\n/)
    assert.match(text, /\r\nSubject: Undelivered Mail Returned to Sender\r\n/)
    assert.match(text, /\r\nAuto-Submitted: auto-replied\r\n/)
    assert.match(text, /Content-Type: multipart\/report; report-type=delivery-status; boundary="BOUND"/)
    const [human, status, returned, ...rest] = parts(dsn)
    assert.equal(rest.length, 0)
    assert.match(human as string, /<b@example\.test>: mx\.example\.test said: 550 no such user/)
    assert.match(status as string, /^Content-Type: message\/delivery-status\r\n\r\nReporting-MTA: dns; out\.test\r\n/)
    assert.match(status as string, /Original-Envelope-Id: ENV1\r\nArrival-Date: /)
    const date = (field: string) => {
      const value = new RegExp(`${field}: (.*)\r\n`).exec(status as string)?.[1] as string
      assert.match(value, /^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} [+-]\d{4}$/)
      return Date.parse(value)
    }
    assert.equal(date('Arrival-Date'), Date.UTC(2026, 10, 28, 12))
    assert.equal(date('Last-Attempt-Date'), Date.UTC(2026, 10, 29, 1, 2, 3))
    assert.match(
      status as string,
      /\r\n\r\nOriginal-Recipient: rfc822; B@example\.test\r\nFinal-Recipient: rfc822; b@example\.test\r\n/,
    )
    assert.match(status as string, /Action: failed\r\nStatus: 5\.1\.1\r\nRemote-MTA: dns; mx\.example\.test\r\n/)
    assert.match(status as string, /Diagnostic-Code: smtp; 550 5\.1\.1 no such user\r\n/)
    assert.equal(returned, 'Content-Type: text/rfc822-headers\r\n\r\nSubject: hi\r\nFrom: <a@src.test>\r\n')
  })

  it('returns the full message for RET=FULL unless it is too large', () => {
    const one = [{ address: 'b@example.test', action: 'failed' as const, status: '5.0.0' as const }]
    const full = parts(Buffer.from(buildDsn({ ...base, ret: 'FULL', recipients: one })))[2]
    assert.equal(full, `Content-Type: message/rfc822\r\n\r\n${original}`)
    const capped = parts(Buffer.from(buildDsn({ ...base, ret: 'FULL', maxFullBytes: 10, recipients: one })))[2]
    assert.match(capped as string, /^Content-Type: text\/rfc822-headers/)
  })

  it('writes delay and relayed reports', () => {
    const delayed = Buffer.from(
      buildDsn({
        ...base,
        recipients: [{ address: 'b@example.test', action: 'delayed', status: '4.4.1', willRetryUntil: base.now }],
      }),
    ).toString()
    assert.match(delayed, /Subject: Delayed Mail/)
    assert.match(delayed, /Action: delayed\r\nStatus: 4\.4\.1\r\nWill-Retry-Until: /)
    assert.match(delayed, /<b@example\.test>: 4\.4\.1/)
    const relayed = Buffer.from(
      buildDsn({ ...base, recipients: [{ address: 'b@example.test', action: 'relayed', status: '2.0.0' }] }),
    ).toString()
    assert.match(relayed, /Subject: Mail Relayed/)
    assert.match(
      Buffer.from(
        buildDsn({ ...base, recipients: [{ address: 'b@example.test', action: 'delivered', status: '2.0.0' }] }),
      ).toString(),
      /Subject: Successful Mail Delivery Report/,
    )
  })

  it('GHSA-m7qc-jh7w-42vc: keeps CR and LF from a remote reply out of the report headers', () => {
    const text = Buffer.from(
      buildDsn({
        ...base,
        recipients: [
          {
            address: 'b@example.test',
            action: 'failed',
            status: '5.0.0',
            diagnostic: { code: 550, lines: ['bad\r\nBcc: victim@example.test'] },
          },
        ],
      }),
    ).toString()
    assert.doesNotMatch(text, /\r\nBcc:/)
    assert.match(text, /Diagnostic-Code: smtp; 550 bad Bcc: victim@example\.test\r\n/)
  })

  // v3 #3647: a DSN is composed before the next hop's 8BITMIME is known, so its text stays 7-bit
  it('labels an ASCII explanation us-ascii and quoted-printables a UTF-8 one', () => {
    const human = (diagnostic: string, address = 'b@example.test') =>
      parts(
        Buffer.from(
          buildDsn({
            ...base,
            recipients: [
              { address, action: 'failed', status: '5.1.1', diagnostic: { code: 550, lines: [diagnostic] } },
            ],
          }),
        ),
      )[0] as string
    assert.match(human('no such user'), /^Content-Type: text\/plain; charset=us-ascii\r\n\r\n/)
    for (const text of [human('Empfänger unbekannt'), human('no such user', 'jörg@example.test')]) {
      const head = text.slice(0, text.indexOf('\r\n\r\n'))
      const body = text.slice(head.length + 4)
      assert.equal(head, 'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable')
      assert.match(body, /^[\t\r\n -~]*$/)
      assert.ok(body.split('\r\n').every((line) => line.length <= 76))
    }
    const qp = human('Empfänger unbekannt')
    assert.match(
      decode(qp.slice(qp.indexOf('\r\n\r\n') + 4)).toString(),
      /<b@example\.test>: 550 Empfänger unbekannt\r\n/,
    )
  })

  it('uses RFC 6533 global delivery status for UTF-8 recipients', () => {
    const text = Buffer.from(
      buildDsn({ ...base, recipients: [{ address: 'jörg@example.test', action: 'failed', status: '5.1.1' }] }),
    ).toString()
    assert.match(text, /Content-Type: message\/global-delivery-status/)
    assert.match(text, /Final-Recipient: utf-8; jörg@example\.test/)
  })

  it('adds a line break before the closing boundary when the original lacks one', () => {
    const text = Buffer.from(
      buildDsn({
        ...base,
        ret: 'FULL',
        original: Buffer.from('Subject: x\r\n\r\nno newline'),
        recipients: [{ address: 'b@example.test', action: 'failed', status: '5.0.0' }],
      }),
    ).toString()
    assert.match(text, /no newline\r\n\r\n--BOUND--\r\n$/)
    const lfOnly = Buffer.from(
      buildDsn({
        ...base,
        original: Buffer.from('Subject: x\n\nbody\n'),
        recipients: [{ address: 'b@example.test', action: 'failed', status: '5.0.0' }],
      }),
    ).toString()
    assert.match(lfOnly, /text\/rfc822-headers\r\n\r\nSubject: x\n\r\n--BOUND--/)
    const noBody = Buffer.from(
      buildDsn({
        ...base,
        original: Buffer.from('Subject: only headers'),
        recipients: [{ address: 'b@example.test', action: 'failed', status: '5.0.0' }],
      }),
    ).toString()
    assert.match(noBody, /Subject: only headers\r\n\r\n--BOUND--/)
    assert.match(Buffer.from(buildDsn({ ...base, recipients: [] })).toString(), /^From: Mail Delivery/)
    assert.match(
      Buffer.from(buildDsn({ ...base, boundary: undefined, messageId: undefined, recipients: [] })).toString(),
      /boundary="dsn-[0-9a-f]{24}"/,
    )
  })

  it('formats addresses', () => {
    const a = envelopeAddress('Joe@Example.Test')
    assert.deepEqual(
      [a.address, a.host, a.user, a.isNull(), a.format()],
      ['Joe@Example.Test', 'example.test', 'Joe', false, '<Joe@Example.Test>'],
    )
    const n = envelopeAddress('<>')
    assert.deepEqual([n.address, n.host, n.user, n.isNull(), n.format()], ['', null, null, true, '<>'])
    assert.ok(isUtf8('ü@x'))
    assert.ok(!isUtf8('u@x'))
  })
})

describe('queueDsn', () => {
  const head = 'Subject: big\r\nFrom: <a@src.test>\r\n\r\n'
  const CHUNKS = 100
  const CHUNK = 64 * 1024
  /** A stored message of a short header and CHUNKS × CHUNK body bytes; `read` counts the bytes taken from it. */
  function setup(ret: 'FULL' | 'HDRS') {
    let read = 0
    const queued: EnqueueRequest[] = []
    const body = () => {
      let i = 0
      return new ReadableStream<Uint8Array>({
        pull(c) {
          const chunk = Buffer.from(i === 0 ? head : 'x'.repeat(CHUNK))
          read += chunk.length
          c.enqueue(chunk)
          if (++i > CHUNKS) c.close()
        },
      })
    }
    const store = {
      body: async () => body(),
      enqueue: async (req: EnqueueRequest) => {
        queued.push(req)
        return [{ id: 'dsn1' }]
      },
    } as unknown as QueueStore
    const item = {
      id: 'q1',
      traceId: 't1',
      tenant: null,
      mailFrom: envelopeAddress('a@src.test'),
      notes: {},
      origin: { session: null, txn: null, remoteIp: null, auth: null },
      dsn: { ret },
      queuedAt: 0,
      priority: 0,
      size: head.length + CHUNKS * CHUNK,
    } as unknown as QueueItem
    const o = {
      store,
      settings: () => ({ me: 'out.test', dsnRet: 'HDRS' as const, dsnMaxFullBytes: 1024 * 1024, maxAgeMs: 1 }),
      log: createLogger({ sinks: [], level: 'emerg' }, { scope: 'config' }),
    }
    const subject = {
      rcpt: { address: envelopeAddress('b@example.test'), params: {} },
      reply: { code: 550, enhanced: '5.1.1', lines: ['no'] },
    } as unknown as Parameters<typeof queueDsn>[3][number]
    return { o, item, subject, queued, read: () => read }
  }
  const text = async (req: EnqueueRequest | undefined) =>
    Buffer.from(await new Response(req?.body).arrayBuffer()).toString()

  it('reads only the header block of a message it returns headers of', async () => {
    for (const ret of ['HDRS', 'FULL'] as const) {
      const t = setup(ret)
      await queueDsn(t.o, t.item, 'failed', [t.subject], 1)
      assert.ok(t.read() < 2 * CHUNK, `${ret}: read ${t.read()} bytes`)
      const dsn = await text(t.queued[0])
      assert.match(dsn, /Content-Type: text\/rfc822-headers\r\n\r\nSubject: big\r\nFrom: <a@src\.test>\r\n\r\n--/)
    }
  })
})
