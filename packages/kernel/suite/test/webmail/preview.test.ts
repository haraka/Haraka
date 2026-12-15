import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EmailBodyPart } from '../../src/webmail/jmap/types.ts'
import { inlineParts, PREVIEW_MAX_BYTES, previewKind } from '../../src/webmail/preview.ts'

test('previewKind: raster images and PDF, never SVG or HTML, nothing huge', () => {
  assert.equal(previewKind('image/PNG', 10), 'image')
  assert.equal(previewKind('image/jpeg; name=x.jpg', 10), 'image')
  assert.equal(previewKind('application/pdf', 10), 'pdf')
  assert.equal(previewKind('image/svg+xml', 10), null)
  assert.equal(previewKind('text/html', 10), null)
  assert.equal(previewKind('image/png', PREVIEW_MAX_BYTES + 1), null)
})

test('inlineParts: only the parts the HTML names, each once, nothing huge', () => {
  const part = (blobId: string, cid: string | null, size = 10): EmailBodyPart => ({
    partId: blobId,
    blobId,
    size,
    name: null,
    type: 'image/png',
    cid,
  })
  const logo = part('b1', '<logo@x>')
  const parts = [
    logo,
    part('b2', '<report@x>', 5_000_000),
    part('b3', null),
    part('b4', '<huge@x>', PREVIEW_MAX_BYTES + 1),
    logo,
  ]
  assert.deepEqual(
    inlineParts(parts, ['logo@x', 'huge@x', 'gone@x']).map((p) => p.blobId),
    ['b1'],
  )
  assert.deepEqual(inlineParts(parts, []), [])
  assert.deepEqual(inlineParts([{ ...logo, blobId: null }], ['logo@x']), [])
})
