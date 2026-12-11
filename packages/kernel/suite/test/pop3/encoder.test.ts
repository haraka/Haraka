import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { dotStuff, encodeChallenge, encodeMultiline, encodeReply, replyLine, topLines } from '../../src/pop3/encoder.ts'

async function run(chunks: readonly string[], ...transforms: TransformStream<Uint8Array, Uint8Array>[]) {
  let pulled = 0
  let stream: ReadableStream<Uint8Array> = new ReadableStream({
    pull(c) {
      const next = chunks[pulled++]
      if (next === undefined) c.close()
      else c.enqueue(Buffer.from(next, 'latin1'))
    },
  })
  for (const t of transforms) stream = stream.pipeThrough(t)
  const out: Uint8Array[] = []
  for await (const c of stream) out.push(c)
  return { text: Buffer.concat(out).toString('latin1'), pulled }
}

/** Every way to cut `text` in two and in three must give the output of the whole. */
async function invariant(text: string, make: () => TransformStream<Uint8Array, Uint8Array>[]) {
  const whole = (await run([text], ...make())).text
  for (let i = 0; i <= text.length; i++) {
    assert.equal((await run([text.slice(0, i), text.slice(i)], ...make())).text, whole, `split at ${i}`)
    for (let j = i; j <= text.length; j += 3)
      assert.equal(
        (await run([text.slice(0, i), text.slice(i, j), text.slice(j)], ...make())).text,
        whole,
        `split at ${i},${j}`,
      )
  }
  return whole
}

describe('replies', () => {
  it('status, response code and text (RFC 2449 §8)', () => {
    assert.equal(replyLine({ ok: true, text: 'hi' }), '+OK hi')
    assert.equal(replyLine({ ok: true, text: '' }), '+OK')
    assert.equal(replyLine({ ok: false, code: 'SYS/TEMP', text: 'later' }), '-ERR [SYS/TEMP] later')
    assert.equal(replyLine({ ok: false, code: 'AUTH', text: '' }), '-ERR [AUTH]')
    assert.equal(Buffer.from(encodeReply({ ok: false, text: 'no' })).toString(), '-ERR no\r\n')
  })

  it('multi-line lists are dot-stuffed and terminated', () => {
    const bytes = encodeMultiline({ ok: true, text: 'list' }, ['TOP', '.hidden', ''])
    assert.equal(Buffer.from(bytes).toString(), '+OK list\r\nTOP\r\n..hidden\r\n\r\n.\r\n')
    assert.equal(Buffer.from(encodeMultiline({ ok: true, text: '0' }, [])).toString(), '+OK 0\r\n.\r\n')
  })

  it('challenges are base64 after "+ "; empty is a bare "+ " (RFC 5034 §4)', () => {
    assert.equal(Buffer.from(encodeChallenge(Buffer.from('Username:'))).toString(), '+ VXNlcm5hbWU6\r\n')
    assert.equal(Buffer.from(encodeChallenge(new Uint8Array(0))).toString(), '+ \r\n')
  })
})

describe('dotStuff', () => {
  it('doubles a leading dot on every line and terminates', async () => {
    const out = await invariant('.a\r\nb.\r\n..\r\n.\r\nend\r\n', () => [dotStuff()])
    assert.equal(out, '..a\r\nb.\r\n...\r\n..\r\nend\r\n.\r\n')
  })

  it('turns bare LF into CRLF and ends an unterminated last line', async () => {
    assert.equal(await invariant('a\n.b\nc', () => [dotStuff()]), 'a\r\n..b\r\nc\r\n.\r\n')
    assert.equal(await invariant('a\r\nb\r', () => [dotStuff()]), 'a\r\nb\r\n.\r\n')
    assert.equal(await invariant('\n\n', () => [dotStuff()]), '\r\n\r\n.\r\n')
  })

  it('an empty message is only the terminator', async () => {
    assert.equal((await run([], dotStuff())).text, '.\r\n')
    assert.equal((await run(['', ''], dotStuff())).text, '.\r\n')
  })
})

describe('topLines', () => {
  const message = 'Subject: x\r\nFrom: y\r\n\r\nline 1\r\n.line 2\r\nline 3\r\n'

  it('sends the header, the blank line and n body lines', async () => {
    assert.equal(await invariant(message, () => [topLines(0)]), 'Subject: x\r\nFrom: y\r\n\r\n')
    assert.equal(await invariant(message, () => [topLines(2)]), 'Subject: x\r\nFrom: y\r\n\r\nline 1\r\n.line 2\r\n')
    assert.equal(await invariant(message, () => [topLines(9)]), message)
  })

  it('composes with dotStuff', async () => {
    const out = await invariant(message, () => [topLines(2), dotStuff()])
    assert.equal(out, 'Subject: x\r\nFrom: y\r\n\r\nline 1\r\n..line 2\r\n.\r\n')
  })

  it('finds the header end with bare LF, and a message without one is all header', async () => {
    assert.equal(await invariant('A: 1\n\nb1\nb2\n', () => [topLines(1)]), 'A: 1\n\nb1\n')
    assert.equal(await invariant('A: 1\r\nB: 2', () => [topLines(1)]), 'A: 1\r\nB: 2')
    assert.equal(await invariant('A: 1\r\n\r\n', () => [topLines(0)]), 'A: 1\r\n\r\n')
  })

  it('a line of one CR that is not followed by LF is not the header end', async () => {
    assert.equal(await invariant('A: 1\r\n\rX\r\n\r\nbody\r\n', () => [topLines(0)]), 'A: 1\r\n\rX\r\n\r\n')
  })

  it('stops pulling the source once the lines are through', async () => {
    const chunks = ['H: 1\r\n\r\n', 'b1\r\n', 'b2\r\n', 'b3\r\n', 'b4\r\n']
    const { text, pulled } = await run(chunks, topLines(1))
    assert.equal(text, 'H: 1\r\n\r\nb1\r\n')
    assert.ok(pulled < chunks.length, `pulled ${pulled}`)
  })
})
