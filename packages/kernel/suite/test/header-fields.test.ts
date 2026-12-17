import assert from 'node:assert/strict'
import { test } from 'node:test'
import { forgedAuthResults, mapFieldsOf } from '../src/header-fields.ts'

const read = async (s: ReadableStream<Uint8Array>) =>
  Buffer.from(await new Response(s).arrayBuffer()).toString('latin1')
const chunked = (text: string, size: number) =>
  ReadableStream.from(
    (function* () {
      for (let i = 0; i < text.length; i += size) yield new Uint8Array(Buffer.from(text.slice(i, i + size), 'latin1'))
    })(),
  )

test('a stream renames the forged fields of its header only, however it is cut', async () => {
  const msg =
    'Authentication-Results: mx.test;\r\n\tdmarc=pass header.from=x.test\r\nSubject: s\r\n\r\n' +
    'Authentication-Results: mx.test; in the body\r\n'
  for (const size of [1, 7, 1000])
    assert.equal(await read(mapFieldsOf(chunked(msg, size), forgedAuthResults('mx.test'))), `Original-${msg}`)
  assert.equal(await read(mapFieldsOf(chunked('Subject: only', 4), forgedAuthResults('mx.test'))), 'Subject: only')
  const huge = `X: ${'a'.repeat(1 << 20)}\r\nAuthentication-Results: mx.test; none\r\n\r\nb`
  assert.equal(await read(mapFieldsOf(chunked(huge, 65536), forgedAuthResults('mx.test'))), huge)
  for (const field of ['Authentication-Results: other.test; none\r\n', 'X-Authentication-Results: mx.test; none\r\n'])
    assert.equal(forgedAuthResults('mx.test')(field), field)
  assert.equal(
    forgedAuthResults('mx.test')('authentication-results : MX.test; none\r\n'),
    'Original-Authentication-Results: MX.test; none\r\n',
  )
})

test('cancelling the filtered stream cancels its source', async () => {
  let cancelled: unknown = null
  const source = new ReadableStream<Uint8Array>({
    pull: (c) => c.enqueue(new Uint8Array(Buffer.from('Subject: s\r\n'))),
    cancel: (reason) => {
      cancelled = reason
    },
  })
  await mapFieldsOf(source, forgedAuthResults('mx.test')).cancel('gone')
  assert.equal(cancelled, 'gone')
})
