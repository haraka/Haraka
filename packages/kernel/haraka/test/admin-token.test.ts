import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { ADMIN_TOKEN_FILE, ensureAdminToken, readAdminToken } from '../src/admin-token.ts'
import { adminTokenOf } from '../src/admin-client.ts'

// Operator access is a token, never an address; local tools find it in the install's data/.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-admin-token-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

test('made once at first start, readable only by its owner, then reused', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'root-'))
  assert.equal(readAdminToken(root), null)
  const token = ensureAdminToken(root)
  assert.match(token, /^[\w-]{43}$/)
  const file = path.join(root, ADMIN_TOKEN_FILE)
  assert.equal(ADMIN_TOKEN_FILE, path.join('data', 'admin.token'))
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(ensureAdminToken(root), token)
  assert.equal(readAdminToken(root), token)
  assert.deepEqual(fs.readdirSync(path.join(root, 'data')), ['admin.token'], 'no temporary file left')
})

const unwritable = { skip: process.getuid?.() === 0 && 'root writes anywhere' }

test('an install root the server may not write: the token goes to data/', unwritable, () => {
  const root = fs.mkdtempSync(path.join(tmp, 'readonly-'))
  fs.mkdirSync(path.join(root, 'data'))
  fs.chmodSync(root, 0o555)
  try {
    const token = ensureAdminToken(root)
    assert.equal(fs.readFileSync(path.join(root, 'data', 'admin.token'), 'utf8'), `${token}\n`)
    // an old token stays where it cannot be removed; data/ wins
    fs.chmodSync(root, 0o755)
    fs.rmSync(path.join(root, 'data', 'admin.token'))
    fs.writeFileSync(path.join(root, 'admin.token'), 'old-token\n')
    fs.chmodSync(root, 0o555)
    assert.equal(ensureAdminToken(root), 'old-token')
    assert.ok(fs.existsSync(path.join(root, 'admin.token')))
    assert.equal(readAdminToken(root), 'old-token')
  } finally {
    fs.chmodSync(root, 0o755)
  }
})

test('a token in the install root moves to data/, once', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'old-'))
  fs.writeFileSync(path.join(root, 'admin.token'), 'old-token\n', { mode: 0o600 })
  assert.equal(readAdminToken(root), 'old-token', 'the CLI reads it before the server moved it')
  assert.equal(ensureAdminToken(root), 'old-token')
  assert.equal(fs.existsSync(path.join(root, 'admin.token')), false)
  assert.equal(fs.readFileSync(path.join(root, ADMIN_TOKEN_FILE), 'utf8'), 'old-token\n')
  assert.equal(ensureAdminToken(root), 'old-token')
})

test('a data/ the server may not write: one line naming the file and the fix', unwritable, () => {
  const root = fs.mkdtempSync(path.join(tmp, 'nodata-'))
  fs.chmodSync(root, 0o555)
  try {
    assert.throws(() => ensureAdminToken(root), {
      code: 'CONFIG_INVALID',
      message: new RegExp(
        `^cannot write ${path.join(root, 'data', 'admin.token')}: permission denied \\(give the user Haraka runs as ${path.join(root, 'data')}, e\\.g\\. sudo install -d -o \\S+ ${path.join(root, 'data')}, or set http\\.ini \\[admin\\] token\\)$`,
      ),
    })
  } finally {
    fs.chmodSync(root, 0o755)
  }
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
  fs.mkdirSync(path.join(root, ADMIN_TOKEN_FILE), { recursive: true })
  assert.throws(() => readAdminToken(root), { code: 'EISDIR' })
})
