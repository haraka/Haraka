import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import type { MimePart } from '@haraka/message-index'
import type { AccountStore, MessageMeta } from '#store'
import { decodePart, decodeQp, fetchResponse, partDecoder } from '../../src/imap/session/fetch.ts'
import { startImap, type TestServer } from './support/fixtures.ts'

const enc = (s: string) => Buffer.from(s, 'latin1')
const dec = (b: Uint8Array) => Buffer.from(b).toString('latin1')
const last = (lines: string[]) => lines.at(-1) as string

/** Feeds `input` to a fresh decoder in pieces of `size` bytes. */
function chunked(encoding: string, input: Uint8Array, size: number): string {
  const d = partDecoder(encoding)
  const out: Uint8Array[] = []
  for (let i = 0; i < input.length; i += size) out.push(d.push(input.subarray(i, i + size)))
  out.push(d.end())
  return dec(Buffer.concat(out))
}

describe('streaming part decoders', () => {
  const qp = enc('hello  \r\nfoo=\r\nbar =3D x=\r\n=4\nend= \t\r\n==41 =\rx= \ry\t\r=3 D=\t\t\nz \r')
  const b64 = enc('aGVs\r\nbG8g d29y!bGQ=aGk=')

  it('gives the same bytes however the input is split', () => {
    const whole = dec(decodeQp(qp))
    for (let size = 1; size <= qp.length; size++)
      assert.equal(chunked('quoted-printable', qp, size), whole, `qp/${size}`)
    for (let size = 1; size <= b64.length; size++)
      assert.equal(chunked('base64', b64, size), 'hello world', `b64/${size}`)
    assert.equal(chunked('binary', enc('a\0b'), 1), 'a\0b')
  })

  it('decodes quoted-printable as RFC 2045 §6.7 reads it', () => {
    assert.equal(dec(decodeQp(qp)), 'hello\r\nfoobar = x=4\r\nend=A =\rx= \ry\t\r=3 Dz \r')
    assert.equal(dec(decodeQp(enc('a \t'))), 'a')
    assert.equal(dec(decodeQp(enc('a=4'))), 'a=4')
    assert.equal(dec(decodePart(enc('YQ==YQ=='), 'base64')), 'a')
  })

  it('keeps a whitespace run longer than any line as data, wherever the input is split (RFC 5322 §2.1.1)', () => {
    const run = enc(`a${' '.repeat(2500)}\r\nb${'\t'.repeat(1000)}c=${' '.repeat(1200)}\r\nd`)
    const whole = dec(decodeQp(run))
    assert.equal(whole, `a${' '.repeat(1996)}\r\nb${'\t'.repeat(1000)}c=${' '.repeat(998)}\r\nd`)
    for (const size of [1, 7, 998, 999, 1000, 4096])
      assert.equal(chunked('quoted-printable', run, size), whole, `${size}`)
  })

  it('refuses an unknown transfer encoding before reading anything', () => {
    assert.throws(() => partDecoder('x-uuencode'), /Unknown Content-Transfer-Encoding/)
  })
})

describe('BINARY of a part read in small chunks', () => {
  const qp = enc('a=3Db=\r\n'.repeat(40000))
  let cancelled = 0
  const store = {
    async openPart({ start, end }: { start: number; end: number }) {
      let at = start
      return new ReadableStream<Uint8Array>({
        pull(c) {
          if (at >= end) return c.close()
          c.enqueue(qp.subarray(at, Math.min(end, at + 1000)))
          at += 1000
        },
        cancel: () => {
          cancelled++
        },
      })
    },
  } as unknown as AccountStore
  const root = {
    header: { start: 0, end: 0 },
    body: { start: 0, end: qp.length },
    children: [],
    message: null,
    transferEncoding: 'quoted-printable',
  } as unknown as MimePart
  const meta = { uid: 1, blob: 'b', index: { root } } as unknown as MessageMeta
  const opts = { uid: false, modseq: false, condstore: false, addFlags: false, flags: () => [] }

  it('skips to a far offset and stops reading after the range', async () => {
    const [item] = await fetchResponse(
      store,
      meta,
      [{ item: 'BINARY[]', section: { part: [] }, peek: true, partial: { offset: 99_999, length: 6 } }],
      opts,
      AbortSignal.timeout(5000),
    )
    assert.ok(item && 'data' in item && item.data instanceof ReadableStream)
    const got: Uint8Array[] = []
    for await (const chunk of item.data) got.push(chunk)
    assert.equal(dec(Buffer.concat(got)), 'a=ba=b')
    assert.equal(cancelled, 2)
  })

  it('cancels the blob stream when the client goes away', async () => {
    cancelled = 0
    const [item] = await fetchResponse(
      store,
      meta,
      [{ item: 'BINARY[]', section: { part: [] }, peek: true }],
      opts,
      AbortSignal.timeout(5000),
    )
    assert.ok(item && 'data' in item && item.data instanceof ReadableStream)
    assert.equal(item.size, 120_000)
    const reader = item.data.getReader()
    await reader.read()
    await reader.cancel()
    assert.equal(cancelled, 1)
  })
})

describe('imap FETCH BINARY of large parts', () => {
  let server: TestServer
  let c: RawImap
  const line = 'caf=C3=A9 and =3D signs, soft=\r\n breaks\r\n'
  const qpBody = line.repeat(8000)
  const decoded = Buffer.from(decodeQp(enc(qpBody)))
  const plain = 'eight bit line\r\n'.repeat(20000)
  const b64Body = (
    Buffer.from(plain)
      .toString('base64')
      .match(/.{1,76}/g) as string[]
  ).join('\r\n')
  const message =
    'From: a@example.com\r\nSubject: big\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n' +
    '--b\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n' +
    `${qpBody}\r\n--b\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64Body}\r\n` +
    `--b\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${plain}\r\n--b--\r\n`
  before(async () => {
    server = await startImap()
    c = new RawImap(server.port)
    await c.greeting
    await c.run('LOGIN alice pw')
    await c.run('APPEND INBOX', message)
    await c.run('SELECT INBOX')
  })
  after(async () => {
    c.close()
    await server.close()
  })

  it('reports the decoded size and streams a partial range of it', async () => {
    const r = await c.run('FETCH 1 (BINARY.SIZE[1] BINARY.PEEK[1]<1000.50> BINARY.PEEK[1]<9999999.5>)')
    assert.match(r[0] as string, new RegExp(`BINARY\\.SIZE\\[1\\] ${decoded.length} `))
    const want = decoded.subarray(1000, 1050).toString('latin1')
    assert.ok((r[0] as string).includes(`BINARY[1]<1000> ~{50}\r\n${want}`))
    assert.ok((r[0] as string).includes(`BINARY[1]<${decoded.length}> {0}\r\n`))
    assert.match(last(r), /OK/)
  })

  it('streams base64 and identity parts the same way', async () => {
    const r = await c.run(
      'FETCH 1 (BINARY.SIZE[2] BINARY.PEEK[2]<16.14> BINARY.SIZE[3] BINARY.PEEK[3]<16.14> BINARY.PEEK[2])',
    )
    assert.match(r[0] as string, new RegExp(`BINARY\\.SIZE\\[2\\] ${plain.length} `))
    assert.match(r[0] as string, new RegExp(`BINARY\\.SIZE\\[3\\] ${plain.length} `))
    assert.ok((r[0] as string).includes('BINARY[2]<16> ~{14}\r\neight bit line'))
    assert.ok((r[0] as string).includes('BINARY[3]<16> ~{14}\r\neight bit line'))
    assert.ok((r[0] as string).includes(`BINARY[2] ~{${plain.length}}\r\n${plain}`))
  })

  it('answers a repeated body item once', async () => {
    const r = await c.run('FETCH 1 (BINARY.PEEK[1]<0.4> BINARY.PEEK[1]<0.4> BODY.PEEK[1]<0.4>)')
    assert.equal((r[0] as string).split('BINARY[1]<0>').length, 2)
    assert.match(r[0] as string, /BODY\[1\]<0> \{4\}\r\ncaf=/)
  })

  it('refuses more than 64 body items in one FETCH', async () => {
    const items = Array.from({ length: 65 }, (_, i) => `BINARY.PEEK[1]<${i}.1>`).join(' ')
    assert.match(last(await c.run(`FETCH 1 (${items})`)), /BAD .*body items/)
    const ok = Array.from({ length: 64 }, (_, i) => `BINARY.PEEK[1]<${i}.1>`).join(' ')
    assert.match(last(await c.run(`FETCH 1 (${ok})`)), /OK/)
  })
})

describe('imap FETCH BODY[] of a part with NUL', () => {
  let server: TestServer
  let c: RawImap
  before(async () => {
    server = await startImap()
    c = new RawImap(server.port)
    await c.greeting
    await c.run('LOGIN alice pw')
    for (const size of [10, 100_000]) {
      const message = Buffer.from(`Subject: nul\r\n\r\n${'a\0b'.repeat(size)}\r\n`, 'latin1')
      c.socket.write(`A${size} APPEND INBOX ~{${message.length}+}\r\n`)
      c.socket.write(Buffer.concat([message, Buffer.from('\r\n')]))
      assert.match((await c.waitLine(5000)) as string, /OK/)
    }
    await c.run('SELECT INBOX')
  })
  after(async () => {
    c.close()
    await server.close()
  })

  it('sends the same octet for NUL however large the section is', async () => {
    for (const [seq, size] of [
      [1, 10],
      [2, 100_000],
    ]) {
      const r = await c.run(`FETCH ${seq} (BODY.PEEK[TEXT]<0.6> BODY.PEEK[TEXT]<${3 * (size as number) - 6}.6>)`)
      assert.ok((r[0] as string).includes('BODY[TEXT]<0> {6}\r\na\x80ba\x80b'), `${seq}: ${r[0]}`)
      assert.ok((r[0] as string).includes(`> {6}\r\na\x80ba\x80b`), `${seq}: ${r[0]}`)
    }
    const whole = (await c.run('FETCH 2 BODY.PEEK[TEXT]'))[0] as string
    assert.ok(whole.includes(`BODY[TEXT] {300002}\r\n${'a\x80b'.repeat(100_000)}\r\n`))
  })
})

describe('BINARY partials of one large part in one FETCH', () => {
  /** A store over `bytes` that counts the octets read, in 1000-octet chunks. */
  const counting = (bytes: Uint8Array) => {
    const counter = { read: 0 }
    const store = {
      async openPart({ start, end }: { start: number; end: number }) {
        let at = start
        return new ReadableStream<Uint8Array>({
          pull(c) {
            if (at >= end) return c.close()
            const chunk = bytes.subarray(at, Math.min(end, at + 1000))
            counter.read += chunk.length
            c.enqueue(chunk)
            at += 1000
          },
        })
      },
    } as unknown as AccountStore
    return { store, counter }
  }
  const metaOf = (bytes: Uint8Array, transferEncoding: string) =>
    ({
      uid: 1,
      blob: 'b',
      index: {
        root: {
          header: { start: 0, end: 0 },
          body: { start: 0, end: bytes.length },
          children: [],
          message: null,
          transferEncoding,
        },
      },
    }) as unknown as MessageMeta
  const opts = { uid: false, modseq: false, condstore: false, addFlags: false, flags: () => [] }
  const read = async (data: unknown) => {
    const got: Uint8Array[] = []
    for await (const chunk of data as ReadableStream<Uint8Array>) got.push(chunk)
    return dec(Buffer.concat(got))
  }

  for (const [name, encoding, bytes] of [
    ['quoted-printable', 'quoted-printable', enc('a=3Db=\r\n'.repeat(80_000))],
    [
      'base64',
      'base64',
      enc(`${Buffer.from('a=b'.repeat(160_000)).toString('base64')}\r\n`.replace(/(.{76})/g, '$1\r\n')),
    ],
    // one long whitespace run: no line end comes to settle it for 200 KB
    [
      'quoted-printable with a long run',
      'quoted-printable',
      enc(`x${' '.repeat(200_000)}a=3Db${'a=3Db'.repeat(80_000)}`),
    ],
  ] as const) {
    it(`decodes the ${name} part about once for 64 reads near its end`, async () => {
      const whole = dec(decodePart(bytes, encoding))
      const { store, counter } = counting(bytes)
      const size = whole.length
      const items = Array.from({ length: 64 }, (_, i) => ({
        item: 'BINARY[]' as const,
        section: { part: [] },
        peek: true,
        partial: { offset: size - 10 - i, length: 3 },
      }))
      const sized = [{ item: 'BINARY.SIZE' as const, section: { part: [] } }, ...items]
      const out = await fetchResponse(store, metaOf(bytes, encoding), sized, opts, AbortSignal.timeout(30_000))
      assert.deepEqual(out[0], { item: 'BINARY.SIZE', section: { part: [] }, size })
      for (const [i, item] of out.slice(1).entries()) {
        assert.ok('data' in item)
        assert.equal(await read(item.data), whole.slice(size - 10 - i, size - 7 - i))
      }
      // two passes per item read 128 parts' worth; sharing what the decoder learnt reads about one
      assert.ok(counter.read < 3 * bytes.length, `${counter.read} octets read for a ${bytes.length}-octet part`)
    })
  }
})
