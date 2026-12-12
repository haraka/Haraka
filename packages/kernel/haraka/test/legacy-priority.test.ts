import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createServer, definePlugin, type Server } from 'haraka'
import { Client, recordSink } from './support.ts'

/** Each v3 method and the native hook append their name here; v3 plugins run in this realm. */
const order: string[] = []
const shared = globalThis as { v3HookOrder?: string[] }

const PLUGINS: Record<string, string> = {
  'pa.js': `
exports.register = function () {
  this.register_hook('helo', 'm', 50)
  this.register_hook('helo', 'n', -50)
  this.register_hook('helo', 'z')
}
for (const m of ['m', 'n', 'z']) exports[m] = function (next) { globalThis.v3HookOrder.push('pa.' + m); next() }
`,
  'pb.js': `
exports.register = function () { this.register_hook('helo', 'm', -100) }
exports.m = function (next) { globalThis.v3HookOrder.push('pb.m'); next() }
`,
  'late.js': `
exports.hook_connect = function (next) {
  this.register_hook('helo', 'later', -100)
  next()
}
exports.later = function (next) { globalThis.v3HookOrder.push('late.later'); next() }
`,
}

const native = definePlugin({
  name: 'native_helo',
  hooks: {
    helo() {
      order.push('native')
    },
  },
})

describe('v3 register_hook priority', () => {
  let root: string
  let server: Server
  let port: number
  const harakaEnv = process.env.HARAKA

  before(async () => {
    shared.v3HookOrder = order
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-legacy-priority-'))
    const cfg = path.join(root, 'config')
    fs.mkdirSync(cfg)
    fs.mkdirSync(path.join(root, 'plugins'))
    for (const [f, src] of Object.entries(PLUGINS)) fs.writeFileSync(path.join(root, 'plugins', f), src)
    const files: Record<string, string> = {
      me: 'mx.test\n',
      'http.ini': '[main]\nenabled=false\n',
      'smtp.ini': '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      plugins: 'pa\nnative_helo\npb\nlate\n',
    }
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), text)
    process.env.HARAKA = root
    server = await createServer({
      config: { dir: cfg, watch: false },
      plugins: [native],
      log: { sinks: [recordSink()] },
    })
    port = (await server.listen())[0]?.info.port ?? 0
  })

  after(async () => {
    await server?.close()
    if (harakaEnv === undefined) delete process.env.HARAKA
    else process.env.HARAKA = harakaEnv
    delete shared.v3HookOrder
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('orders a hook by priority, then config/plugins position, then registration; native hooks at 0', async () => {
    // late.js registers its helo hook from its connect hook, after register() returned (v3 #3734)
    const c = await Client.connect(port)
    await c.read()
    assert.match(await c.send('HELO client.test'), /^250 /)
    c.close()
    assert.deepEqual(order, ['pb.m', 'late.later', 'pa.n', 'pa.z', 'native', 'pa.m'])
  })
})
