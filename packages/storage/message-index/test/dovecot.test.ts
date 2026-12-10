import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { compareMessage, type Reference } from '../../../../conformance/imap/index-diff/run.ts'

/**
 * Dovecot 2.4's FETCH output (ENVELOPE, BODYSTRUCTURE, RFC822.SIZE and every BODY[section]) for hand-made broken and
 * unusual messages, recorded with conformance/imap/index-diff (its README).
 */
const refs = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'dovecot-fetch.json'), 'utf8'),
) as Reference[]

describe('the index matches Dovecot', () => {
  for (const [i, ref] of refs.entries()) {
    it(`message ${i + 1}: ${JSON.stringify(ref.bytes.slice(0, 60))}`, () => {
      const unexplained = compareMessage(i + 1, ref).filter((d) => !d.reason)
      assert.deepEqual(unexplained, [])
    })
  }
})
