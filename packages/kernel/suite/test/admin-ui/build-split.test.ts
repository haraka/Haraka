import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { appBuild, entryOf } from '../../src/admin-ui/build.ts'

test('a lazy module is a chunk of its own, and the entry file is still the one that holds the app', async () => {
  const esbuild = await import('esbuild')
  const out = await mkdtemp(path.join(tmpdir(), 'admin-split-'))
  try {
    const entry = path.join(import.meta.dirname, 'support/split-fixture/main.ts')
    const result = await esbuild.build(appBuild(entry, path.join(out, 'assets'), false))
    const outputs = Object.keys(result.metafile.outputs)
      .map((o) => path.relative(out, o).split(path.sep).join('/'))
      .filter((o) => !o.endsWith('.map'))
    // a chunk made for a file named app-… sits beside the entry, whichever comes first
    for (const order of [outputs, [...outputs].reverse()]) {
      const script = entryOf(order, 'js')
      assert.match(script, /^assets\/app-[A-Z0-9]{8}\.js$/)
      assert.match(entryOf(order, 'css'), /^assets\/app-[A-Z0-9]{8}\.css$/)
      assert.match(await readFile(path.join(out, script), 'utf8'), /import\(/)
      assert.doesNotMatch(await readFile(path.join(out, script), 'utf8'), /lazy/)
    }
    assert.ok(
      outputs.some((o) => /^assets\/app-notes-[A-Z0-9]{8}\.js$/.test(o)),
      outputs.join(),
    )
  } finally {
    await rm(out, { recursive: true, force: true })
  }
})
