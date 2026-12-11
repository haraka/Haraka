import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SOURCE_LIMIT, sourceText } from '../../src/webmail/source.ts'

const bytes = (...parts: (string | number[])[]) =>
  new Blob(parts.map((p) => (typeof p === 'string' ? new TextEncoder().encode(p) : new Uint8Array(p))))

test('sourceText: UTF-8 lines as UTF-8, a line with raw 8-bit bytes byte for byte', async () => {
  const blob = bytes('From: a@example.test\r\nSubject: Caf', [0xe9], '\r\nX-Note: à la carte\r\n\r\nno newline')
  assert.deepEqual(await sourceText(blob), {
    text: 'From: a@example.test\r\nSubject: Café\r\nX-Note: à la carte\r\n\r\nno newline',
    truncated: false,
  })
})

test('sourceText: reads only the first SOURCE_LIMIT bytes of a bigger message', async () => {
  const blob = bytes('Subject: big\n\n', 'a'.repeat(SOURCE_LIMIT))
  const { text, truncated } = await sourceText(blob)
  assert.equal(truncated, true)
  assert.equal(text.length, SOURCE_LIMIT)
  assert.ok(text.startsWith('Subject: big\n\naaa'))
  assert.deepEqual(await sourceText(bytes('abcdef'), 6), { text: 'abcdef', truncated: false })
})
