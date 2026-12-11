import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { rewriteTarget, rewriteTree, stageDist } from '../../tools/dist-stage.ts'
import { tmpDir, writeTree } from '../support/tmp.ts'

describe('rewriteTarget', () => {
  it('rewrites ./src/*.ts and src/*.ts to dist/*.js and leaves other targets alone', () => {
    assert.equal(rewriteTarget('./src/index.ts'), './dist/index.js')
    assert.equal(rewriteTarget('./src/sub/entry.ts'), './dist/sub/entry.js')
    assert.equal(rewriteTarget('src/cli.ts'), 'dist/cli.js')
    assert.equal(rewriteTarget('./dist/index.js'), './dist/index.js')
    assert.equal(rewriteTarget('./plugins/foo.js'), './plugins/foo.js')
    assert.equal(rewriteTarget('./src/data.json'), './src/data.json')
  })
})

describe('stageDist', () => {
  it('rewrites exports and bin, updates .bin symlinks, chmods bin files, and prunes non-runtime files', () => {
    const dir = tmpDir('dist-stage')
    writeTree(dir, {
      'package.json': JSON.stringify({ workspaces: ['packages/*/*', 'plugins/*'] }),
      'packages/g/app/package.json': JSON.stringify({
        name: '@haraka/app',
        exports: {
          '.': './src/index.ts',
          './sub': { import: './src/sub.ts', types: './dist/sub.d.ts' },
          './list': ['./src/a.ts', null, 1, true],
        },
        imports: { '#mod': './src/mod/index.ts', '#mod/*': './src/mod/*.ts' },
        bin: { app: './src/cli.ts', missing: './src/missing.ts' },
      }),
      'packages/g/app/src/index.ts': 'export const x = 1\n',
      'packages/g/app/dist/index.js': 'export const x = 1\n',
      'packages/g/app/dist/index.d.ts': 'export declare const x: number\n',
      'packages/g/app/dist/index.js.map': '{}',
      'packages/g/app/dist/nested/sub.js': 'export const y = 2\n',
      'packages/g/app/dist/nested/sub.d.ts.map': '{}',
      'packages/g/app/dist/cli.js': '#!/usr/bin/env node\n',
      'packages/g/app/ui/main.tsx': '',
      'packages/g/app/ui-dist/index.html': '<!doctype html>\n',
      'packages/g/app/test/a.test.ts': '',
      'packages/g/app/tsconfig.build.json': '{}',
      'packages/g/app/README.md': '# app\n',
      'packages/g/strbin/package.json': JSON.stringify({
        name: 'strbin',
        exports: './src/index.ts',
        bin: './src/bin.ts',
      }),
      'packages/g/strbin/dist/index.js': 'export {}\n',
      'packages/g/strbin/dist/bin.js': '#!/usr/bin/env node\n',
      'packages/g/strbin/plugins/legacy.js': 'exports.register = () => {}\n',
      'packages/g/nameless/package.json': JSON.stringify({
        bin: './src/tool.ts',
      }),
      'packages/g/nameless/dist/tool.js': '#!/usr/bin/env node\n',
      'plugins/plain/package.json': JSON.stringify({
        name: '@haraka/plain',
        exports: { '.': './dist/index.js' },
        bin: { plain: './dist/cli.js' },
      }),
      'plugins/plain/dist/index.js': 'export {}\n',
      'plugins/plain/src/index.ts': 'export {}\n',
    })

    const binDir = path.join(dir, 'node_modules', '.bin')
    fs.mkdirSync(binDir, { recursive: true })
    fs.symlinkSync('../@haraka/app/src/cli.ts', path.join(binDir, 'app'))
    fs.symlinkSync('../strbin/src/bin.ts', path.join(binDir, 'strbin'))

    const summary = stageDist({ root: dir })
    assert.deepEqual(summary, {
      packages: 4,
      rewrittenExports: 2,
      rewrittenImports: 1,
      rewrittenBins: 3,
      updatedBinLinks: 2,
    })

    const appPkg = JSON.parse(fs.readFileSync(path.join(dir, 'packages/g/app/package.json'), 'utf8'))
    assert.deepEqual(appPkg.exports, {
      '.': './dist/index.js',
      './sub': { import: './dist/sub.js', types: './dist/sub.d.ts' },
      './list': ['./dist/a.js', null, 1, true],
    })
    assert.deepEqual(appPkg.imports, { '#mod': './dist/mod/index.js', '#mod/*': './dist/mod/*.js' })
    assert.deepEqual(appPkg.bin, { app: './dist/cli.js', missing: './dist/missing.js' })
    assert.equal(fs.readlinkSync(path.join(binDir, 'app')), '../@haraka/app/dist/cli.js')
    assert.equal(fs.readlinkSync(path.join(binDir, 'strbin')), '../strbin/dist/bin.js')
    assert.equal(fs.statSync(path.join(dir, 'packages/g/app/dist/cli.js')).mode & 0o111, 0o111)

    assert.equal(fs.existsSync(path.join(dir, 'packages/g/app/src')), false)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/app/ui')), false)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/app/test')), false)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/app/tsconfig.build.json')), false)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/app/README.md')), false)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/app/dist/index.d.ts')), false)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/app/dist/index.js.map')), false)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/app/dist/nested/sub.d.ts.map')), false)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/app/dist/index.js')), true)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/app/dist/nested/sub.js')), true)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/app/ui-dist/index.html')), true)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/strbin/plugins/legacy.js')), true)
  })

  it('keeps src/ and maps when prune is false', () => {
    const dir = tmpDir('dist-stage-noprune')
    writeTree(dir, {
      'package.json': JSON.stringify({ workspaces: ['packages/*/*'] }),
      'packages/g/p/package.json': JSON.stringify({ name: 'p', exports: { '.': './src/index.ts' } }),
      'packages/g/p/src/index.ts': 'export const a = 1\n',
      'packages/g/p/dist/index.js': 'export const a = 1\n',
      'packages/g/p/dist/index.d.ts': 'export declare const a: number\n',
    })
    const summary = stageDist({ root: dir, prune: false })
    assert.equal(summary.rewrittenExports, 1)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/p/src/index.ts')), true)
    assert.equal(fs.existsSync(path.join(dir, 'packages/g/p/dist/index.d.ts')), true)
  })

  it('throws when a workspace package has not been built', () => {
    const dir = tmpDir('dist-stage-missing')
    writeTree(dir, {
      'package.json': JSON.stringify({ workspaces: ['packages/*/*'] }),
      'packages/g/unbuilt/package.json': JSON.stringify({ name: 'unbuilt', exports: { '.': './src/index.ts' } }),
    })
    assert.throws(() => stageDist({ root: dir }), /missing dist\//)
  })

  it('compiled store-sqlite and search-fts5 fork their sibling .js children without src/', async () => {
    const dir = tmpDir('dist-children')
    fs.symlinkSync(path.resolve('node_modules'), path.join(dir, 'node_modules'))
    const suite = 'packages/kernel/suite'
    const { imports } = JSON.parse(fs.readFileSync(path.join(suite, 'package.json'), 'utf8'))
    // the compiled modules reach each other through the suite's # imports, mapped to dist/ as in the published manifest
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', imports: rewriteTree(imports) }))
    const tsc = path.resolve('node_modules/typescript/bin/tsc')
    const out = path.join(dir, 'dist')
    execFileSync(process.execPath, [tsc, '-p', `${suite}/tsconfig.build.json`, '--outDir', out])

    const ftsMod = (await import(pathToFileURL(path.join(out, 'search-fts5', 'process.js')).href)) as {
      startFts5Process: (o: { dir: string }) => {
        watermark(a: string): Promise<bigint>
        pid(): number | null
        close(): Promise<void>
      }
    }
    const idx = ftsMod.startFts5Process({ dir: path.join(dir, 'search-data') })
    try {
      assert.equal(await idx.watermark('acct@example.test'), 0n)
      assert.ok(idx.pid() !== null)
    } finally {
      await idx.close()
    }

    const storeMod = (await import(pathToFileURL(path.join(out, 'store-sqlite', 'supervisor.js')).href)) as {
      startStoreProcesses: (o: { dir: string; socketDir: string; count: number; fsync: boolean }) => Promise<{
        sockets: readonly string[]
        children(): readonly { pid?: number }[]
        close(): Promise<void>
      }>
    }
    const procs = await storeMod.startStoreProcesses({
      dir: path.join(dir, 'accounts'),
      socketDir: path.join(dir, 'sockets'),
      count: 1,
      fsync: false,
    })
    try {
      assert.equal(procs.sockets.length, 1)
      assert.ok(procs.children()[0]?.pid !== undefined)
    } finally {
      await procs.close()
    }
  })
})
