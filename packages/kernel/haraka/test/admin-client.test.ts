import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { adminClient } from '../src/admin-client.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-admin-client-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

/** A config dir holding `files`. */
function install(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(tmp, 'config-'))
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
  return dir
}

test('a wildcard listener is reached on the loopback of its family', async () => {
  for (const [host, url] of [
    ['0.0.0.0', 'http://127.0.0.1:25080'],
    ['::', 'http://[::1]:25080'],
    ['192.0.2.1', 'http://192.0.2.1:25080'],
  ]) {
    const client = await adminClient(install({ 'http.ini': `[main]\nhost=${host}\nport=25080\n` }), fetch)
    assert.equal(client.url, url)
    assert.equal(client.fetch, fetch)
    await client.close()
  }
})

test('tls=true without both PEM files is plain http, as the daemon then serves it', async () => {
  const client = await adminClient(
    install({ 'http.ini': '[main]\nenabled=false\ntls=true\n[admin]\ntoken=t\n' }),
    fetch,
  )
  assert.deepEqual([client.url, client.token, client.enabled], ['http://127.0.0.1:8080', 't', false])
  await client.close()
})
