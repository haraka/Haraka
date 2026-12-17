import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authResultsOf, withoutFieldsOf } from '../src/header-fields.ts'

const read = async (s: ReadableStream<Uint8Array>) =>
  Buffer.from(await new Response(s).arrayBuffer()).toString('latin1')
const chunked = (text: string, size: number) =>
  ReadableStream.from(
    (function* () {
      for (let i = 0; i < text.length; i += size) yield new Uint8Array(Buffer.from(text.slice(i, i + size), 'latin1'))
    })(),
  )

test('a stream loses the matching fields of its header only, however it is cut', async () => {
  const msg =
    'Authentication-Results: mx.test;\r\n\tdmarc=pass header.from=x.test\r\nSubject: s\r\n\r\n' +
    'Authentication-Results: mx.test; in the body\r\n'
  for (const size of [1, 7, 1000])
    assert.equal(
      await read(withoutFieldsOf(chunked(msg, size), authResultsOf('mx.test'))),
      'Subject: s\r\n\r\nAuthentication-Results: mx.test; in the body\r\n',
    )
  assert.equal(await read(withoutFieldsOf(chunked('Subject: only', 4), authResultsOf('mx.test'))), 'Subject: only')
  const huge = `X: ${'a'.repeat(1 << 20)}\r\nAuthentication-Results: mx.test; none\r\n\r\nb`
  assert.equal(await read(withoutFieldsOf(chunked(huge, 65536), authResultsOf('mx.test'))), huge)
  assert.equal(authResultsOf('mx.test')('Authentication-Results: other.test; none\r\n'), false)
  assert.equal(authResultsOf('mx.test')('X-Authentication-Results: mx.test; none\r\n'), false)
})

test('cancelling the filtered stream cancels its source', async () => {
  let cancelled: unknown = null
  const source = new ReadableStream<Uint8Array>({
    pull: (c) => c.enqueue(new Uint8Array(Buffer.from('Subject: s\r\n'))),
    cancel: (reason) => {
      cancelled = reason
    },
  })
  await withoutFieldsOf(source, authResultsOf('mx.test')).cancel('gone')
  assert.equal(cancelled, 'gone')
})
