import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { testImage } from '../../conformance/lib/test-images.ts'

const pinned: Record<string, string> = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, '../../conformance/lib/test-images.json'), 'utf8'),
)

test('a test image is its Docker Hub name pinned to a digest, or the same under a mirror', () => {
  const digest = pinned['postgres:17'] as string
  assert.equal(testImage('postgres:17', ''), `postgres:17@${digest}`)
  assert.equal(
    testImage('postgres:17', 'ghcr.io/haraka/test-images'),
    `ghcr.io/haraka/test-images/postgres:17@${digest}`,
  )
  assert.throws(() => testImage('postgres:16', ''), /postgres:16 is not in conformance\/lib\/test-images.json/)
})

test('every test image names a tag and pins an index digest', () => {
  for (const [name, digest] of Object.entries(pinned)) {
    assert.match(name, /^[a-z0-9./-]+:[\w.-]+$/, name)
    assert.match(digest, /^sha256:[0-9a-f]{64}$/, name)
  }
})
