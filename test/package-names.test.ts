import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { workspaceDirs } from '../tools/lib/workspaces.ts'

const ROOT = path.join(import.meta.dirname, '..')

/**
 * Unscoped `haraka-*` names belong to the haraka org's v3-line packages (haraka-test-fixtures, haraka-plugin-*, …): a
 * package here under one of them shadows the org's package in any install that resolves both. v4 owns `haraka`,
 * `haraka-suite` and new `@haraka/*` names only.
 */
test('every package under packages/ has a v4-owned npm name', () => {
  const manifests = execFileSync('git', ['ls-files', 'packages/**/package.json'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .filter((file) => file !== '' && !file.includes('/test/fixtures/'))
  const names = manifests
    .map((file) => ({ file, name: JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8')).name }))
    .filter(({ name }) => name !== undefined)
  assert.ok(names.length > 1)
  const foreign = names.filter(({ name }) => !['haraka', 'haraka-suite'].includes(name) && !name.startsWith('@haraka/'))
  assert.deepEqual(foreign, [])
})

// npm provenance rejects a publish whose repository.url is not the repo the workflow runs in
test('every published workspace names haraka/Haraka as its repository, homepage and bugs', () => {
  const wrong = workspaceDirs(ROOT)
    .map((dir) => ({ dir, pkg: JSON.parse(fs.readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8')) }))
    .filter(({ pkg }) => !pkg.private)
    .filter(
      ({ dir, pkg }) =>
        pkg.repository?.type !== 'git' ||
        pkg.repository.url !== 'git+https://github.com/haraka/Haraka.git' ||
        pkg.repository.directory !== dir ||
        pkg.homepage !== 'https://harakamail.com' ||
        pkg.bugs?.url !== 'https://github.com/haraka/Haraka/issues',
    )
    .map(({ dir }) => dir)
  assert.deepEqual(wrong, [])
})
