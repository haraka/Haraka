import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, describe, it } from 'node:test'
import { standInHook, v3StandIn } from '../../src/v3/core-imports.ts'
import { Plugin } from '../../src/v3/index.ts'
import * as domains from '../../src/v3/domains.ts'

describe('v3 core imports of bundled plugins (haraka/Haraka#3730)', () => {
  let tree: string
  const write = (file: string, source: string) => {
    fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true })
    fs.writeFileSync(path.join(tree, file), source)
    return pathToFileURL(path.join(tree, file)).href
  }

  before(() => {
    // a module's URL is its real path (macOS: /private/var)
    tree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-v3-tree-')))
    registerHooks(standInHook(tree))
  })
  after(() => fs.rmSync(tree, { recursive: true, force: true }))

  it("gives a plugin's import of v3 core the object haraka_require gives", async () => {
    const plugin = write(
      'plugins/queue/core.js',
      `import outbound from '../../outbound/index.js'
import queuelib from '../../outbound/queue.js'
import connection from '../../connection.js'
import * as domains from '../../domains.mjs'
export { outbound, queuelib, connection, domains }`,
    )
    const mod = await import(plugin)
    assert.equal(mod.outbound, Plugin.prototype.haraka_require.call({}, 'outbound'))
    assert.equal(typeof mod.outbound.send_trans_email, 'function')
    assert.equal(mod.domains.kind, domains.kind)
    assert.equal(path.basename(mod.queuelib.queue_dir), 'queue')
    assert.equal(mod.connection.is_hostname_or_ip('mx.example.com'), true)
    assert.equal(mod.connection.is_hostname_or_ip('[192.0.2.1]'), true)
    assert.equal(mod.connection.is_hostname_or_ip('bad host'), false)
    assert.equal(mod.connection.is_hostname_or_ip(undefined), false)
  })

  it('leaves a missing module of any other name missing', async () => {
    const missing = write('plugins/missing.js', "import '../nope.js'\n")
    await assert.rejects(import(missing), { code: 'ERR_MODULE_NOT_FOUND' })
    const bare = write('plugins/bare.js', "import 'no-such-package-v3'\n")
    await assert.rejects(import(bare), { code: 'ERR_MODULE_NOT_FOUND' })
  })

  it('maps only relative imports from a file inside the tree', () => {
    const parent = pathToFileURL(path.join(tree, 'plugins', 'p.js')).href
    assert.equal(v3StandIn(tree, '../outbound', parent), '#v3/outbound')
    assert.equal(v3StandIn(tree, 'outbound', parent), undefined)
    assert.equal(v3StandIn(tree, '../outbound', undefined), undefined)
    assert.equal(v3StandIn(tree, '../outbound', 'node:fs'), undefined)
    assert.equal(v3StandIn(tree, '../../outbound', parent), undefined)
  })
})
