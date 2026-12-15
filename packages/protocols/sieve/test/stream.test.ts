// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Sieve scripts write variables as ${name}
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { messageIndexer } from '@haraka/message-index'
import { headerEnd, MAX_HEADER_BYTES } from '../src/message.ts'
import { SieveMessage } from '../src/index.ts'
import { editedText, sieve, summary } from './support.ts'

const latin1 = (text: string) => Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'latin1')

const indexOf = (bytes: Uint8Array) => {
  const b = messageIndexer.builder()
  b.push(bytes)
  return b.end({ blob: '' as never, internalDate: 0 })
}

/** A re-openable source handing out `size`-byte chunks. */
const chunked = (bytes: Uint8Array, size: number) => () =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.subarray(i, i + size))
      c.close()
    },
  })

/**
 * The script's result for the message read whole, and read through streams of small chunks: the same for each window
 * size. Returns the results with whole values (default) and with 16-byte windows.
 */
async function sameStreamed(script: string, bytes: Uint8Array): Promise<string[][]> {
  const out: string[][] = []
  for (const maxBodyValue of [1 << 20, 16]) {
    const limits = { maxBodyValue }
    const whole = await sieve(script, new SieveMessage(bytes), { limits })
    assert.equal(whole.error, null)
    for (const chunk of [1, 7, 4096]) {
      const streamed = await sieve(script, await SieveMessage.stream(chunked(bytes, chunk), indexOf(bytes)), { limits })
      assert.deepEqual(summary(streamed), summary(whole), `chunks of ${chunk}, windows of ${maxBodyValue}`)
      if (whole.edited) assert.equal(await editedText(streamed), await editedText(whole))
    }
    out.push(summary(whole))
  }
  return out
}

/** `if <test> { addflag "<n>"; }` for each test: the flags say which held. */
const flagged = (tests: readonly string[]) =>
  `require ["body", "imap4flags", "variables", "regex", "relational", "comparator-i;ascii-numeric", "foreverypart", "mime", "extracttext", "editheader"];
${tests.map((t, i) => `if ${t} { addflag "t${i}"; }`).join('\n')}`

const MIXED = latin1(`From: a@example.com
Subject: windows
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="xx"

The prologue line
--xx
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: quoted-printable

soft =
break, soft with blanks = \t
end, =3D equals, =G literal, =A literal, caf=C3=A9 au lait, bare =
lf
--xx
Content-Type: text/plain; charset=iso-8859-1
Content-Transfer-Encoding: base64

${Buffer.from('Gr\u00fc\u00dfe aus K\u00f6ln, ein langer Satz', 'latin1').toString('base64')}
--xx
Content-Type: text/plain; charset=x-unknown-charset

unknown charset, read as UTF-8: \u00c3\u00a9t\u00c3\u00a9
--xx
Content-Type: text/plain

legacy text: na\u00efve caf\u00e9
--xx
Content-Type: text/html; charset=utf-8

<p>Some <i>html</i> here &amp; there</p>
--xx
Content-Type: message/rfc822

Subject: inner subject that is long
X-Inner: yes

inner body
--xx--
The epilogue line
`)

describe('a message read through its stream', () => {
  it('body tests, extracttext and editheader see what they see in memory', async () => {
    const flags = await sameStreamed(
      `${flagged([
        'body :text :contains "soft break, soft with blanks end"',
        'body :text :contains "= equals, =G literal, =A literal, caf\u00e9 au lait"',
        'body :text :contains "bare lf"',
        'body :text :contains "Gr\u00fc\u00dfe aus K\u00f6ln"',
        'body :text :contains "read as UTF-8: \u00e9t\u00e9"',
        'body :text :contains "na\u00efve caf\u00e9"',
        'body :text :contains "html  here & there"',
        'body :text :contains "<i>"',
        'body :text :count "eq" :comparator "i;ascii-numeric" "6"',
        'body :text :matches "soft*"',
        'body :text :is "Gr\u00fc\u00dfe aus K\u00f6ln, ein langer Satz"',
        'body :text :value "gt" "a"',
        'body :text :contains ""',
        'body :content "multipart" :contains "prologue line"',
        'body :content "multipart" :contains "epilogue line"',
        'body :content "message/rfc822" :contains "inner subject that is long"',
        'body :raw :contains "--xx--"',
        'body :raw :contains "=C3=A9"',
        'body :raw :regex "^The prologue"',
        'body :content "text/plain" :contains ["nothing", "here either", "Satz"]',
        'header :mime :anychild :contains "X-Inner" "yes"',
        'exists :mime :anychild "X-Inner"',
      ])}
foreverypart { if header :mime :type "Content-Type" "text" { extracttext :first 30 "t"; addheader :last "X-T" "\${t}"; } }`,
      MIXED,
    )
    assert.deepEqual(flags, [
      ['keep(implicit)[t0 t1 t2 t3 t4 t5 t6 t8 t9 t10 t11 t12 t13 t14 t15 t16 t17 t18 t19 t20 t21]'],
      // in windows :contains still finds every string; the HTML conversion and :is see the first 16 characters
      ['keep(implicit)[t0 t1 t2 t3 t4 t5 t8 t9 t11 t12 t13 t14 t15 t16 t17 t18 t19 t20 t21]'],
    ])
  })

  it('a multipart without a closing delimiter has an empty epilogue; one without a boundary is one value', async () => {
    const open = latin1(
      'Subject: open\nContent-Type: multipart/mixed; boundary="yy"\n\nprologue without line end--yy\nContent-Type: text/plain\n\npart\n',
    )
    assert.deepEqual(
      await sameStreamed(
        flagged([
          'body :content "multipart" :contains "prologue without line end"',
          'body :content "multipart" :is ""',
          'body :content "multipart" :contains "part"',
        ]),
        open,
      ),
      [['keep(implicit)[t0 t1]'], ['keep(implicit)[t0 t1]']],
    )
    const closedAtEnd = latin1('Subject: x\nContent-Type: multipart/mixed; boundary="yy"\n\npro\n--yy\n\npart\n--yy--')
    assert.deepEqual(await sameStreamed(flagged(['body :content "multipart" :is ["pro", ""]']), closedAtEnd), [
      ['keep(implicit)[t0]'],
      ['keep(implicit)[t0]'],
    ])
    const noBoundary = latin1(
      'Subject: x\nContent-Type: multipart/mixed\n\nonly text in a multipart without a boundary\n',
    )
    assert.deepEqual(
      await sameStreamed(flagged(['body :content "multipart" :contains "without a boundary"']), noBoundary),
      [['keep(implicit)[t0]'], ['keep(implicit)[t0]']],
    )
  })

  it('a header block without a blank line in its first MiB ends at its last complete line there', async () => {
    const line = `X-Filler: ${'f'.repeat(68)}\r\n`
    const head = line.repeat(Math.ceil(MAX_HEADER_BYTES / line.length) + 1)
    const bytes = Buffer.from(`Subject: huge\r\n${head}\r\nbody text\r\n`)
    const end = headerEnd(bytes)
    assert.ok(end.body <= MAX_HEADER_BYTES && end.body > MAX_HEADER_BYTES - line.length)
    assert.equal(end.header, end.body)
    const whole = new SieveMessage(bytes)
    const streamed = await SieveMessage.stream(chunked(bytes, 4096), indexOf(bytes))
    assert.equal(streamed.bodyStart, whole.bodyStart)
    assert.deepEqual(streamed.headers, whole.headers)
    assert.equal(whole.headers.at(-1)?.raw, line.trimEnd())
    // a short message without a blank line is all header
    assert.deepEqual(headerEnd(Buffer.from('Subject: x\r\nX: y')), { header: 16, body: 16 })
  })

  it(':contains reads a large value once for all its keys', async () => {
    const bytes = latin1(`Subject: big\n\n${'a quoted line of text\n'.repeat(1 << 16)}needle\n`)
    let opened = 0
    const open = chunked(bytes, 4096)
    const counted = () => {
      opened++
      return open()
    }
    const keys = Array.from({ length: 20 }, (_, i) => `"miss${i}"`).join(', ')
    const msg = await SieveMessage.stream(counted, indexOf(bytes))
    const at = opened
    const r = await sieve(`require "body"; if body :raw :contains [${keys}, "needle"] { discard; }`, msg)
    assert.deepEqual(summary(r), ['discard'])
    assert.ok(opened - at <= 2, `opened ${opened - at} times`)
  })
  it('a part header past the limit keeps its complete lines', async () => {
    const field = `X-Long: ${'l'.repeat(70)}\r\n`
    const bytes = Buffer.from(
      `Subject: x\r\nContent-Type: multipart/mixed; boundary="zz"\r\n\r\n--zz\r\nContent-Type: text/plain\r\n${field.repeat(Math.ceil(MAX_HEADER_BYTES / field.length) + 1)}X-Late: yes\r\n\r\nbody\r\n--zz--\r\n`,
    )
    const flags = await sieve(
      flagged(['header :mime :anychild :contains "X-Long" "lll"', 'exists :mime :anychild "X-Late"']),
      await SieveMessage.stream(chunked(bytes, 65536), indexOf(bytes)),
    )
    assert.deepEqual(summary(flags), ['keep(implicit)[t0]'])
  })

  it('an edited message read in part can be cancelled', async () => {
    const message = await SieveMessage.stream(chunked(MIXED, 64), indexOf(MIXED))
    const edited = (await sieve('require "editheader"; addheader "X-A" "1";', message)).edited
    assert.ok(edited)
    const reader = edited.open().getReader()
    assert.match(new TextDecoder().decode((await reader.read()).value), /^X-A: 1\r\nFrom: a@example.com\r\n/)
    await reader.cancel()
    const whole = Buffer.from(await new Response(edited.open()).arrayBuffer())
    assert.deepEqual(whole, Buffer.concat([Buffer.from('X-A: 1\r\n'), MIXED]))
  })
})
