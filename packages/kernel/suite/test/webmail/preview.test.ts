import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PREVIEW_MAX_BYTES, previewKind } from '../../src/webmail/preview.ts'

test('previewKind: raster images and PDF, never SVG or HTML, nothing huge', () => {
  assert.equal(previewKind('image/PNG', 10), 'image')
  assert.equal(previewKind('image/jpeg; name=x.jpg', 10), 'image')
  assert.equal(previewKind('application/pdf', 10), 'pdf')
  assert.equal(previewKind('image/svg+xml', 10), null)
  assert.equal(previewKind('text/html', 10), null)
  assert.equal(previewKind('image/png', PREVIEW_MAX_BYTES + 1), null)
})
