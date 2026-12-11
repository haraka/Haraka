import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { lifecycle, packedManifest, prepack } from '../../tools/prepack.ts'
import type { Runner } from '../../tools/lib/process.ts'
import { tmpDir, writeTree } from '../support/tmp.ts'

describe('packedManifest', () => {
  it('points exports, imports, main, types and bin at dist/ and pins * dependencies and peers to the version', () => {
    const pkg = {
      name: 'haraka',
      version: '4.0.0-alpha.1',
      exports: { '.': './src/index.ts', './config': './src/config.ts' },
      imports: { '#core': './src/core/index.ts', '#core/*': './src/core/*.ts' },
      bin: { haraka: './src/bin.ts' },
      dependencies: { '@haraka/core': '*', yaml: '^2.9.1' },
      peerDependencies: { '@haraka/postgres': '*' },
      devDependencies: { haraka: '*' },
    }
    assert.deepEqual(packedManifest(pkg), {
      ...pkg,
      exports: { '.': './dist/index.js', './config': './dist/config.js' },
      imports: { '#core': './dist/core/index.js', '#core/*': './dist/core/*.js' },
      bin: { haraka: './dist/bin.js' },
      main: './dist/index.js',
      types: './dist/index.d.ts',
      dependencies: { '@haraka/core': '4.0.0-alpha.1', yaml: '^2.9.1' },
      peerDependencies: { '@haraka/postgres': '4.0.0-alpha.1' },
    })
  })

  it('takes main from a string exports, and sets none without a root export', () => {
    assert.deepEqual(packedManifest({ exports: './src/index.ts' }), {
      exports: './dist/index.js',
      main: './dist/index.js',
      types: './dist/index.d.ts',
    })
    assert.deepEqual(packedManifest({ exports: { './a': './src/a.ts' } }), {
      exports: { './a': './dist/a.js' },
    })
    assert.deepEqual(packedManifest({ name: 'x' }), { name: 'x' })
  })
})

describe('the pack lifecycle', () => {
  function workspace() {
    const dir = tmpDir('prepack')
    const manifest = JSON.stringify({
      name: '@haraka/a',
      version: '4.0.0-alpha.1',
      type: 'module',
      exports: { '.': './src/index.ts' },
      dependencies: { '@haraka/b': '*' },
    })
    writeTree(dir, { 'package.json': manifest, 'tsconfig.build.json': '{}' })
    const read = () => fs.readFileSync(path.join(dir, 'package.json'), 'utf8')
    return { dir, manifest, read }
  }
  const tsc: Runner = async (_, args) => {
    writeTree(path.dirname(args.at(-1) as string), { 'dist/index.js': 'export {}\n' })
    return 0
  }

  it('npm pack: prepack writes the published manifest, postpack puts the workspace one back', async () => {
    const { dir, manifest, read } = workspace()
    await lifecycle('prepack', 'pack', dir, tsc)
    const packed = JSON.parse(read())
    assert.equal(packed.main, './dist/index.js')
    assert.deepEqual(packed.dependencies, { '@haraka/b': '4.0.0-alpha.1' })
    await lifecycle('postpack', 'pack', dir)
    assert.equal(read(), manifest)
    assert.deepEqual(fs.readdirSync(dir).sort(), ['dist', 'package.json', 'tsconfig.build.json'])
  })

  it('npm publish: the published manifest stays until postpublish, since npm re-reads it after postpack', async () => {
    const { dir, manifest, read } = workspace()
    await lifecycle('prepack', 'publish', dir, tsc)
    await lifecycle('postpack', 'publish', dir)
    assert.equal(JSON.parse(read()).main, './dist/index.js')
    await lifecycle('postpublish', 'publish', dir)
    assert.equal(read(), manifest)
  })

  it('a prepack after a failed publish starts from the saved workspace manifest', async () => {
    const { dir, manifest, read } = workspace()
    await prepack(dir, tsc)
    await prepack(dir, tsc)
    await lifecycle('postpack', 'pack', dir)
    assert.equal(read(), manifest)
  })

  it('a failed build fails the pack and leaves package.json alone', async () => {
    const { dir, manifest, read } = workspace()
    await assert.rejects(
      prepack(dir, async () => 2),
      /: tsc failed$/,
    )
    assert.equal(read(), manifest)
    await lifecycle('other', 'pack', dir)
    assert.equal(read(), manifest)
  })
})
