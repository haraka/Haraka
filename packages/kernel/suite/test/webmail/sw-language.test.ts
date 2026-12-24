import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { serviceWorkerBuild } from '../../src/webmail/build.ts'
import { LANGUAGE_PREF, workerLocale, workerTranslator } from '../../src/webmail/sw-language.ts'
import { notice } from './support/worker-fixture/notice.i18n.ts'

describe('the service worker text mechanism', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-sw-text-'))
  let built: string
  let show: (stored: unknown, languages: readonly string[], count: number) => Promise<string[]>
  before(async () => {
    const esbuild = await import('esbuild')
    built = path.join(out, 'sw.mjs')
    await esbuild.build(
      serviceWorkerBuild(path.join(import.meta.dirname, 'support/worker-fixture/entry.ts'), built, false),
    )
    show = ((await import(pathToFileURL(built).href)) as { show: typeof show }).show
  })
  after(() => fs.rmSync(out, { recursive: true, force: true }))

  it('ships both languages in the one file the worker is, with no import() left to run', () => {
    const js = fs.readFileSync(built, 'utf8')
    assert.match(js, /New mail/)
    assert.match(js, /Nouveau courriel/)
    assert.doesNotMatch(js, /\bimport\(["'`]/)
    assert.deepEqual(fs.readdirSync(out), ['sw.mjs'])
  })

  it('writes in the language the page stored, else the browser’s, else English', async () => {
    assert.deepEqual(await show('fr-CA', ['en-US'], 3), ['Nouveau courriel', '3 nouveaux messages'])
    assert.deepEqual(await show('en', ['fr-CA'], 1), ['New mail', '1 new message'])
    assert.deepEqual(await show(undefined, ['fr-FR', 'en'], 0), ['Nouveau courriel', '0 nouveau message'])
    assert.deepEqual(await show(undefined, ['de-DE'], 2), ['New mail', '2 new messages'])
    assert.deepEqual(await show(7, [], 2), ['New mail', '2 new messages'])
  })

  it('gives the translator of a namespace in the worker’s language', async () => {
    assert.equal((await workerTranslator(notice, 'fr-CA')).t('title'), 'Nouveau courriel')
    assert.equal((await workerTranslator(notice, 'en')).t('title'), 'New mail')
  })

  it('reads the language from a key of its own', () => {
    assert.equal(LANGUAGE_PREF, 'language')
    assert.equal(workerLocale('fr', []), 'fr-CA')
    assert.equal(workerLocale('', ['fr']), 'fr-CA')
  })
})
