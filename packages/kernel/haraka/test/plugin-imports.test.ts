import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createServer, type Server } from 'haraka'

const PLUGIN = `import { definePlugin, reject } from 'haraka'

export default definePlugin({
  name: 'blocker',
  hooks: {
    mail: (_ctx, from) => (from.host === 'blocked.example' ? reject(550, '5.7.1', 'blocked') : undefined),
  },
})
`

describe('a native plugin in an install without node_modules', () => {
  let root: string
  let server: Server
  before(async () => {
    // outside the workspace: no node_modules/haraka on the plugin's path, as with a global install
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-plugin-imports-'))
    const cfg = path.join(root, 'config')
    fs.mkdirSync(cfg)
    fs.mkdirSync(path.join(root, 'plugins'))
    fs.writeFileSync(path.join(root, 'plugins', 'blocker.ts'), PLUGIN)
    fs.writeFileSync(path.join(cfg, 'plugins'), 'blocker\n')
    fs.writeFileSync(path.join(cfg, 'services'), 'smtp\n')
    fs.writeFileSync(path.join(cfg, 'http.ini'), '[main]\nenabled=false\n')
    fs.writeFileSync(path.join(cfg, 'log.ini'), '[main]\nlevel=emerg\n')
    fs.writeFileSync(path.join(cfg, 'smtp.ini'), '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n')
    server = await createServer({ config: { dir: cfg, watch: false } })
  })
  after(async () => {
    await server?.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("imports 'haraka' from the running server", async () => {
    const conn = server.inject('mx')
    await conn.read()
    conn.write('EHLO client.test\r\n')
    await conn.read()
    conn.write('MAIL FROM:<x@blocked.example>\r\n')
    assert.match(Buffer.from(await conn.read()).toString(), /^550 5\.7\.1 blocked/)
    await conn.end()
  })

  it('still fails on any other missing package', async () => {
    const source = PLUGIN.replace("from 'haraka'", "from 'haraka-not-installed'").replace("'blocker'", "'broken'")
    fs.writeFileSync(path.join(root, 'plugins', 'broken.ts'), source)
    fs.writeFileSync(path.join(root, 'config', 'plugins'), 'broken\n')
    await assert.rejects(createServer({ config: { dir: path.join(root, 'config'), watch: false } }), {
      code: 'ERR_MODULE_NOT_FOUND',
    })
  })
})
