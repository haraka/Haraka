import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { codeOnly } from '../../tools/spread/check.ts'
import { tmpDir, writeTree } from '../support/tmp.ts'

const ROOT = path.join(import.meta.dirname, '../..')
const I18N = path.join(ROOT, 'packages/kernel/haraka/src/i18n')

describe('haraka/i18n as a leaf module', () => {
  it('imports no node: module and names no browser global', () => {
    for (const file of fs.readdirSync(I18N)) {
      const source = fs.readFileSync(path.join(I18N, file), 'utf8')
      assert.ok(!/['"]node:/.test(source), `${file} imports a node: module`)
      assert.ok(
        !/\b(?:document|window|localStorage|navigator)\b/.test(codeOnly(source)),
        `${file} names a browser global`,
      )
    }
  })

  it('bundles for the browser like the suite apps do, with fr-CA as a lazy chunk', async () => {
    const esbuild = await import('esbuild')
    const dir = tmpDir('i18n-bundle')
    writeTree(dir, {
      'entry.ts': [
        "import { defineNamespace, formatBytes, loadCatalogs, negotiate, registerCatalog } from 'haraka/i18n'",
        "const probe = defineNamespace('probe', { hello: 'Hello, {name}' } as const)",
        "registerCatalog('probe', 'fr-CA', () => import('./probe.fr-CA.ts'))",
        'export async function run() {',
        "  const failed = await loadCatalogs('fr-CA', ['probe'])",
        "  return [failed, negotiate({ accept: 'de, fr-FR;q=0.5' }), probe.in('fr-CA').t('hello', { name: 'Ann' }), formatBytes('fr-CA', 1536)]",
        '}',
      ].join('\n'),
      'probe.fr-CA.ts': "export default { hello: 'Bonjour, {name}' }\n",
    })
    const result = await esbuild.build({
      entryPoints: { entry: path.join(dir, 'entry.ts') },
      outdir: path.join(dir, 'out'),
      entryNames: '[name]-[hash]',
      chunkNames: '[name]-[hash]',
      bundle: true,
      splitting: true,
      format: 'esm',
      target: 'es2022',
      minify: true,
      metafile: true,
      logLevel: 'silent',
      nodePaths: [path.join(ROOT, 'node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    const outputs = Object.keys(result.metafile.outputs)
    assert.ok(
      outputs.some((o) => /probe\.fr-CA-[\w]+\.js$/.test(o)),
      outputs.join(', '),
    )
    const external = Object.values(result.metafile.outputs).flatMap((o) => o.imports.filter((i) => i.external))
    assert.deepEqual(external, [])
    const entry = outputs.find((o) => /\/entry-[\w]+\.js$/.test(o)) as string
    const module = (await import(pathToFileURL(path.resolve(ROOT, entry)).href)) as { run: () => Promise<unknown[]> }
    assert.deepEqual(await module.run(), [[], 'fr-CA', 'Bonjour, Ann', '1,5\u00a0Ko'])
  })
})
