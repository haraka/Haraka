import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { ADMIN_TOKEN_FILE, ensureAdminToken, readAdminToken } from '../src/admin-token.ts'
import { adminTokenOf } from '../src/admin-client.ts'

// Operator access is a token, never an address; local tools find it in the install root.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-admin-token-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

test('made once at first start, readable only by its owner, then reused', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'root-'))
  assert.equal(readAdminToken(root), null)
  const token = ensureAdminToken(root)
  assert.match(token, /^[\w-]{43}$/)
  const file = path.join(root, ADMIN_TOKEN_FILE)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(ensureAdminToken(root), token)
  assert.equal(readAdminToken(root), token)
  assert.deepEqual(fs.readdirSync(root), [ADMIN_TOKEN_FILE], 'no temporary file left')
})

test('workers starting together agree on one token', async () => {
  const root = fs.mkdtempSync(path.join(tmp, 'race-'))
  const script = `import { ensureAdminToken } from ${JSON.stringify(path.join(import.meta.dirname, '..', 'src', 'admin-token.ts'))}; process.stdout.write(ensureAdminToken(${JSON.stringify(root)}))`
  const run = () =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, NODE_V8_COVERAGE: '' },
      })
      let out = ''
      child.stdout.on('data', (d) => (out += d))
      child.on('error', reject)
      child.on('close', () => resolve(out))
    })
  const tokens = await Promise.all([run(), run(), run(), run()])
  assert.equal(new Set(tokens).size, 1, tokens.join(' '))
  assert.equal(tokens[0], readAdminToken(root))
})

test('the CLI sends the configured token, else the install file', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'cli-'))
  fs.mkdirSync(path.join(root, 'config'))
  assert.equal(adminTokenOf(path.join(root, 'config'), 'configured'), 'configured')
  assert.equal(adminTokenOf(path.join(root, 'config'), undefined), null)
  const token = ensureAdminToken(root)
  assert.equal(adminTokenOf(path.join(root, 'config'), ''), token)
  assert.equal(adminTokenOf(root, null), token)
})

test('an unreadable token file is an error, not "no token"', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'dir-'))
  fs.mkdirSync(path.join(root, ADMIN_TOKEN_FILE))
  assert.throws(() => readAdminToken(root), { code: 'EISDIR' })
})
