import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { matchGlob } from '#files'

describe('matchGlob', () => {
  const yes: [string, string][] = [
    ['*', ''],
    ['*', 'anything'],
    ['a*', 'a'],
    ['a*', 'abc'],
    ['*.txt', 'notes.txt'],
    ['*.TXT', 'notes.txt'],
    ['a?c', 'abc'],
    ['a?c', 'a😀c'],
    ['*a*b*c*', 'xxaxxbxxcxx'],
    ['a**b', 'ab'],
    ['report ?.pdf', 'Report 1.PDF'],
    ['\u00fc*', 'u\u0308ber'],
    ['', ''],
  ]
  for (const [pattern, text] of yes)
    it(`${JSON.stringify(pattern)} matches ${JSON.stringify(text)}`, () => assert.equal(matchGlob(pattern, text), true))

  const no: [string, string][] = [
    ['a', ''],
    ['', 'a'],
    ['a?c', 'ac'],
    ['a?c', 'abbc'],
    ['*.txt', 'notes.txt.bak'],
    ['*a', 'ab'],
    ['a*b*c', 'acb'],
    ['?', ''],
    ['[a]', 'a'],
    ['a.c', 'abc'],
  ]
  for (const [pattern, text] of no)
    it(`${JSON.stringify(pattern)} does not match ${JSON.stringify(text)}`, () =>
      assert.equal(matchGlob(pattern, text), false))

  it('takes regular expression syntax literally', () => {
    assert.equal(matchGlob('(a+)+$', '(a+)+$'), true)
    assert.equal(matchGlob('(a+)+$', 'aaaa'), false)
  })

  it('finishes a many-wildcard pattern against a long non-match', () => {
    const started = Date.now()
    assert.equal(matchGlob('*a*a*a*a*a*a*a*a*b', 'a'.repeat(5000)), false)
    assert.ok(Date.now() - started < 5000)
  })

  it('takes the fold from the caller', () => {
    assert.equal(
      matchGlob('A', 'a', (s) => s),
      false,
    )
  })
})
