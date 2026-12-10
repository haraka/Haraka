import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspaceDirs } from '../tools/lib/workspaces.ts'

const packages = workspaceDirs().map((dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')))

/**
 * Node refuses to strip types under node_modules. Workspace packages are symlinked there, and Node resolves the
 * realpath (packages/<group>/<name>/src/..., plugins/<name>/src/...), so their .ts sources load without a build step.
 */
for (const pkg of packages) {
  test(`${pkg.name} resolves through its node_modules symlink to a .ts source outside node_modules`, async () => {
    const resolved = fileURLToPath(import.meta.resolve(pkg.name))
    assert.match(resolved, /\/(packages\/[^/]+|plugins)\/[^/]+\/src\/index\.ts$/)
    assert.doesNotMatch(resolved, /node_modules/)
    assert.equal(typeof (await import(pkg.name)), 'object')
  })
}

test('every workspace package declares the engine floor and ESM', () => {
  for (const pkg of packages) {
    assert.equal(pkg.type, 'module', pkg.name)
    assert.equal(pkg.engines?.node, '>=24.22', pkg.name)
    assert.equal(pkg.license, 'MIT', pkg.name)
  }
})

test('--preserve-symlinks breaks it: the path stays under node_modules and Node refuses to strip types', () => {
  const run = () =>
    execFileSync(
      process.execPath,
      ['--preserve-symlinks', '--input-type=module', '-e', "await import('@haraka/core')"],
      {
        stdio: 'pipe',
      },
    )
  assert.throws(run, /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/)
})
