import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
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
    // plain http: the base fetch, without a dispatcher
    const inits: (RequestInit | undefined)[] = []
    const base = (async (_input: unknown, init?: RequestInit) => {
      inits.push(init)
      return new Response('')
    }) as typeof fetch
    const client = await adminClient(install({ 'http.ini': `[main]\nhost=${host}\nport=25080\n` }), base)
    assert.equal(client.url, url)
    await client.fetch(`${url}/x`)
    assert.deepEqual(inits, [undefined])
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

test('the CLI modules every worker loads leave undici unloaded until an https client is made', () => {
  const cli = pathToFileURL(path.join(import.meta.dirname, '..', 'src', 'cli.ts')).href
  const probe = `
    import { registerHooks } from 'node:module'
    let loaded = false
    registerHooks({ resolve: (specifier, context, next) => ((loaded ||= specifier === 'undici'), next(specifier, context)) })
    await import(${JSON.stringify(cli)})
    process.stdout.write(String(loaded))`
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8' })
  assert.equal(out.stderr, '')
  assert.equal(out.stdout, 'false')
})
