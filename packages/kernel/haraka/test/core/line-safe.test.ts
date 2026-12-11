import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assertHeaderField, assertLineSafe, type HarakaError, hasControl } from '../../src/core/index.ts'

const unsafe = (fn: () => unknown) => assert.throws(fn, (e: HarakaError) => e.code === 'UNSAFE_VALUE')

describe('line safety', () => {
  it('finds C0, DEL and C1 controls', () => {
    for (const c of ['\r', '\n', '\0', '\t', '\x1b', '\x7f', '\u0085']) assert.equal(hasControl(`a${c}b`), true, c)
    assert.equal(hasControl('alice@example.com pässwörd ✓'), false)
  })

  it('assertLineSafe passes clean text through and refuses a control', () => {
    assert.equal(assertLineSafe('alice', 'user'), 'alice')
    unsafe(() => assertLineSafe('alice\r\nmkdir x', 'user'))
  })

  it('assertHeaderField allows folding only', () => {
    assertHeaderField('Subject', 'hello\r\n\tworld\n there')
    for (const v of ['a\r\nBcc: x', 'a\nB: x', 'a\rb', 'a\0', 'a\r\n', 'a\x1b'])
      unsafe(() => assertHeaderField('Subject', v))
    for (const n of ['', 'Sub ject', 'Sub:ject', 'Sübject', 'X\r\nY']) unsafe(() => assertHeaderField(n, 'v'))
  })
})
