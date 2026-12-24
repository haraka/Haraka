import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { serviceWorkerBuild } from '../../src/webmail/build.ts'

const ROOT = path.join(import.meta.dirname, '../..')

describe('the notices the service worker writes', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-sw-notices-'))
  after(() => fs.rmSync(out, { recursive: true, force: true }))

  it('ships both languages inside sw.js, with no import() left to run', async () => {
    const esbuild = await import('esbuild')
    const file = path.join(out, 'sw.js')
    await esbuild.build(
      serviceWorkerBuild(path.join(ROOT, 'ui/webmail/sw.ts'), file, false, { BUILD: '"app.js"', CHUNKS: '{}' }),
    )
    const js = fs.readFileSync(file, 'utf8')
    for (const text of ['New mail', 'Nouveau courriel', 'Notifications are on', 'Les notifications sont activ'])
      assert.ok(js.includes(text), text)
    assert.doesNotMatch(js, /\bimport\(["'`]/)
    assert.deepEqual(fs.readdirSync(out), ['sw.js'])
  })

  it('writes them in the language the page stored, else the browser’s, else English', async () => {
    const esbuild = await import('esbuild')
    const file = path.join(out, 'notices.mjs')
    await esbuild.build(
      serviceWorkerBuild(path.join(import.meta.dirname, 'support/worker-fixture/notices.ts'), file, false),
    )
    const { shown } = (await import(pathToFileURL(file).href)) as {
      shown: (stored: unknown, languages: readonly string[]) => Promise<string[]>
    }
    const en = ['New mail', 'You have new messages', 'Notifications are on']
    const fr = ['Nouveau courriel', 'Vous avez de nouveaux messages', 'Les notifications sont activées']
    assert.deepEqual(await shown('fr-CA', ['en-US']), fr)
    assert.deepEqual(await shown('en', ['fr-CA']), en)
    assert.deepEqual(await shown(undefined, ['fr-FR', 'en']), fr)
    assert.deepEqual(await shown(undefined, ['de-DE']), en)
    assert.deepEqual(await shown(7, ['de']), en)
  })
})
