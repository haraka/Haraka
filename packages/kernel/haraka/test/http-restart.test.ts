import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { it } from 'node:test'
import { tmpDir, writeTree } from '../../../../test/support/tmp.ts'
import { createServer } from '../src/create-server.ts'
import { recordSink } from './support.ts'

it('a reload of the HTTP listener keys says they need a restart; other http.ini keys apply', async () => {
  const root = tmpDir('http-restart')
  writeTree(root, {
    'config/smtp.ini': '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
    'config/http.ini': '[main]\nenabled=false\nport=0\n',
  })
  const log = recordSink()
  const server = await createServer({ config: { dir: path.join(root, 'config'), watch: false }, log: { sinks: [log] } })
  try {
    const warned = () => log.records.filter((r) => r.level === 'warn' && r.msg.startsWith('http.ini')).map((r) => r.msg)
    fs.writeFileSync(path.join(root, 'config', 'http.ini'), '[main]\nenabled=false\nport=0\naccess_log=true\n')
    await server.reload()
    assert.deepEqual(warned(), [])
    fs.writeFileSync(path.join(root, 'config', 'http.ini'), '[main]\nenabled=true\nport=8025\n')
    await server.reload()
    assert.deepEqual(warned(), ['http.ini: [main] enabled, port changed: restart Haraka to apply'])
    assert.equal(server.http, null)
  } finally {
    await server.close()
  }
})
