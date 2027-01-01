// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Sieve scripts write variables as ${name}
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { compile } from '@haraka/sieve'
import { snoozedFileinto } from '../../src/sieve/snoozed.ts'

const boxes = [
  { name: 'INBOX', specialUse: [] },
  { name: 'Later', specialUse: ['\\Snoozed'] },
  { name: 'Work', specialUse: [] },
]

const script = (source: string) => {
  const c = compile(source)
  if (!c.ok) throw new Error(c.error.message)
  return c.script
}

describe('a fileinto into the snoozed mailbox', () => {
  it('is found by the name of the mailbox, wherever the command sits', () => {
    const s = script(`require ["fileinto", "foreverypart"];
      if header :contains "subject" "a" { if true { fileinto "Later"; } }
      foreverypart { fileinto "Work"; }`)
    assert.equal(snoozedFileinto(s, boxes), 'Later')
  })

  it('is found by the reserved name Snoozed and by the special use', () => {
    assert.equal(snoozedFileinto(script('require "fileinto"; fileinto "Snoozed";'), []), 'Snoozed')
    assert.equal(
      snoozedFileinto(
        script('require ["fileinto", "special-use"]; fileinto :specialuse "\\\\Snoozed" "Anywhere";'),
        [],
      ),
      'Anywhere',
    )
  })

  it('is not there in a script that files elsewhere, or names a folder only at run time', () => {
    assert.equal(snoozedFileinto(script('require "fileinto"; fileinto "Work";'), boxes), null)
    assert.equal(
      snoozedFileinto(script('require ["fileinto", "variables"]; set "f" "Later"; fileinto "${f}";'), boxes),
      null,
    )
    assert.equal(snoozedFileinto(script('keep;'), boxes), null)
  })
})
