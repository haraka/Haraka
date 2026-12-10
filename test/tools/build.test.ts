import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { build } from '../../tools/build.ts'
import { runInherit } from '../../tools/lib/process.ts'
import { workspaceDirs } from '../../tools/lib/workspaces.ts'
import { tmpDir, writeTree } from '../support/tmp.ts'

describe('build', () => {
  it('runs tsc per workspace package and loads each emitted entry', async () => {
    const dir = tmpDir('build')
    writeTree(dir, {
      'package.json': JSON.stringify({ workspaces: ['packages/*/*', 'plugins/*'] }),
      'packages/g/README.md': '',
      'packages/g/ok/package.json': '{}',
      'packages/g/ok/tsconfig.build.json': '{}',
      'packages/g/app/package.json': JSON.stringify({ scripts: { 'build:ui': 'node build-ui.js' } }),
      'packages/g/app/tsconfig.build.json': '{}',
      'packages/g/badui/package.json': JSON.stringify({ scripts: { 'build:ui': 'exit 1' } }),
      'packages/g/badui/tsconfig.build.json': '{}',
      'packages/g/broken/package.json': '{}',
      'packages/g/broken/tsconfig.build.json': '{}',
      'plugins/unloadable/package.json': '{}',
      'plugins/unloadable/tsconfig.build.json': '{}',
      'plugins/no-config/package.json': '{}',
      'plugins/no-config/src/index.ts': '',
      'plugins/no-manifest/tsconfig.build.json': '{}',
    })
    const emitted: Record<string, string> = {
      ok: 'export const a = 1\n',
      app: 'export {}\n',
      badui: 'export {}\n',
      unloadable: 'throw new Error("boom")\n',
    }
    const dirs = workspaceDirs(dir)
    assert.deepEqual(dirs, [
      'packages/g/app',
      'packages/g/badui',
      'packages/g/broken',
      'packages/g/ok',
      'plugins/no-config',
      'plugins/unloadable',
    ])
    const failures = await build(
      dirs.map((d) => path.join(dir, d)),
      async (cmd, args) => {
        if (cmd === 'npm') {
          const pkg = args.at(-1) as string
          if (pkg.endsWith('badui')) return 1
          writeTree(pkg, { 'ui-dist/index.html': '<!doctype html>\n' })
          return 0
        }
        const pkg = path.dirname(args.at(-1) as string)
        const name = path.basename(pkg)
        if (name === 'broken') return 2
        writeTree(pkg, { 'dist/index.js': emitted[name] as string })
        return 0
      },
    )
    assert.deepEqual(failures, [
      'badui: build:ui failed',
      'broken: tsc failed',
      'unloadable: dist/index.js does not load: boom',
    ])
    assert.ok(fs.existsSync(path.join(dir, 'packages/g/app/ui-dist/index.html')))
  })
})

describe('runInherit', () => {
  it('resolves with the exit code, 1 for a signal, and rejects when the command is missing', async () => {
    assert.equal(await runInherit(process.execPath, ['-e', 'process.exit(3)']), 3)
    assert.equal(await runInherit(process.execPath, ['-e', 'process.kill(process.pid, "SIGKILL")']), 1)
    await assert.rejects(runInherit(path.join(tmpDir('x'), 'missing'), []), /ENOENT/)
    assert.ok(fs.existsSync(process.execPath))
  })
})
