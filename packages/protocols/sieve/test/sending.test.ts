// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Sieve scripts write variables as ${name}
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { includedScripts, sendingCommands } from '../src/index.ts'
import { compiled } from './support.ts'

const found = (source: string) => sendingCommands(compiled(source)).map((s) => `${s.command}@${s.pos.line}`)

describe('sendingCommands', () => {
  it('finds each command that sends, with its line', () => {
    assert.deepEqual(found('redirect "a@example.com";'), ['redirect@1'])
    assert.deepEqual(found('require "copy";\nredirect :copy "a@example.com";'), ['redirect@2'])
    assert.deepEqual(found('require "vacation";\nvacation "away";'), ['vacation@2'])
    assert.deepEqual(found('require "reject";\nreject "no";'), ['reject@2'])
    assert.deepEqual(found('require "ereject";\nereject "no";'), ['ereject@2'])
    assert.deepEqual(found('require "enotify";\nnotify "MAILTO:a@example.com";'), ['notify@2'])
  })

  it('looks inside every branch and nested test', () => {
    const src = [
      'require ["fileinto", "vacation"];',
      'if anyof (header :is "x" "1", allof (true, false)) { fileinto "A"; }',
      'elsif header :is "y" "2" { if true { if false { redirect "b@example.com"; } } }',
      'else { vacation "away"; }',
    ].join('\n')
    assert.deepEqual(found(src), ['redirect@3', 'vacation@4'])
  })

  it('counts a notify method that is not constant; skips other constant methods and quiet scripts', () => {
    assert.deepEqual(found('require ["enotify", "variables"];\nset "m" "mailto:a@example.com";\nnotify "${m}";'), [
      'notify@3',
    ])
    assert.deepEqual(found('require "enotify";\nnotify "xmpp:a@example.com";'), [])
    assert.deepEqual(found('require "fileinto";\nif true { fileinto "A"; } else { discard; }\nkeep;'), [])
  })
})

describe('includedScripts', () => {
  it('lists personal and global includes in every branch', () => {
    const s = compiled('require "include";\ninclude "a";\nif true { include :global :optional "b"; }')
    assert.deepEqual(
      includedScripts(s).map((i) => `${i.location}:${i.name}@${i.pos.line}`),
      ['personal:a@2', 'global:b@3'],
    )
  })
})
