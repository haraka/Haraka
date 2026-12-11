import { test } from 'node:test'
import assert from 'node:assert/strict'

import { schema } from '@haraka/config/schema'
import { davConfigShape } from '#suite/dav/index'
import { imapConfigShape } from '#suite/imap/index'
import { storeConfigShape } from 'haraka-suite/store'

// A shipped shape must compile, and an empty file must be valid: every key has a default or is optional.
for (const [file, shape] of [
  ['dav.ini', davConfigShape],
  ['imap.ini', imapConfigShape],
  ['store.ini', storeConfigShape],
] as const) {
  test(`${file} defaults validate`, () => {
    const r = schema(shape)['~standard'].validate({})
    assert.ok(!('issues' in r && r.issues), JSON.stringify(r))
  })
}
