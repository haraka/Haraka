import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { buildUi } from '../../src/webmail/build.ts'

describe('the built webmail', () => {
  let out: string
  let built: Awaited<ReturnType<typeof buildUi>>
  let assets: string[]
  before(async () => {
    out = await mkdtemp(path.join(tmpdir(), 'webmail-i18n-build-'))
    built = await buildUi({ outDir: out, minify: false })
    assets = await readdir(path.join(out, 'assets'))
  })
  after(() => rm(out, { recursive: true, force: true }))

  it('bundles English with the app and loads French as a chunk of its own', async () => {
    const chunk = assets.find((a) => /^core\.fr-CA-[A-Z0-9]{8}\.js$/.test(a))
    assert.ok(chunk, assets.join())
    const french = await readFile(path.join(out, 'assets', chunk), 'utf8')
    assert.match(french, /Le mode automatique/)
    const app = await readFile(path.join(out, built.script), 'utf8')
    assert.match(app, /Automatic follows your browser/)
    assert.doesNotMatch(app, /Le mode automatique/)
    assert.match(app, /import\("\.\/core\.fr-CA-[A-Z0-9]{8}\.js"\)/)
  })

  it('names the French chunks to the service worker, which cannot look them up', async () => {
    const worker = await readFile(path.join(out, 'sw.js'), 'utf8')
    const chunk = assets.find((a) => a.startsWith('core.fr-CA-') && a.endsWith('.js'))
    assert.ok(worker.includes(`assets/${chunk}`))
  })
})
