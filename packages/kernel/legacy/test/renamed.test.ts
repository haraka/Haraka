import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parsePluginsFile } from '@haraka/core'
import { renameV3Plugins, v3Renamed } from '../src/index.ts'

describe('v3 renamed plugins (plugins.js plugins.deprecated)', () => {
  it('loads the new name with v3 notice, once per scope, and keeps other names', () => {
    const notices: string[] = []
    const file = renameV3Plugins(
      parsePluginsFile(
        'dnsbl\nspf\nharaka-plugin-dnswl\ndata.headers\ndata.nomsgid\ndkim_sign\n[listener:sub]\nrate_limit\nrcpt_to.max_count\ndnsbl\n',
      ),
      (t) => void notices.push(t),
    )
    assert.deepEqual(
      file.bindings.map((b) => [b.plugin, b.scope.kind, b.position]),
      [
        ['dns-list', 'server', 0],
        ['spf', 'server', 1],
        ['headers', 'server', 2],
        ['dkim_sign', 'server', 3],
        ['limit', 'listener', 4],
        ['dns-list', 'listener', 5],
      ],
    )
    assert.equal(notices[0], "dnsbl has been replaced by 'dns-list'. Please update config/plugins")
    assert.equal(notices.length, 7)
    assert.equal(v3Renamed.dkim_sign, undefined)
  })
  it('keeps an old name the install has its own plugin for', () => {
    const file = renameV3Plugins(
      parsePluginsFile('relay_all\ndnsbl\n'),
      () => undefined,
      (n) => n === 'relay_all',
    )
    assert.deepEqual(
      file.bindings.map((b) => b.plugin),
      ['relay_all', 'dns-list'],
    )
  })
})
