import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const ROOT = path.join(import.meta.dirname, '..')

interface Config {
  readonly use?: { readonly locale?: string }
  readonly projects?: readonly { readonly name: string; readonly use?: { readonly locale?: string } }[]
}

// A project that sets no locale runs in the browser's own, so a test written for English fails on a French machine.
test('every Playwright project pins an English locale, so a developer’s own language cannot change the tests', async () => {
  const files = fs.globSync('e2e/**/playwright.config.ts', { cwd: ROOT })
  assert.ok(files.length >= 6, files.join())
  for (const file of files) {
    const config = ((await import(pathToFileURL(path.join(ROOT, file)).href)) as { default: Config }).default
    const projects = config.projects?.length ? config.projects : [{ name: 'default', use: {} }]
    for (const project of projects)
      assert.match(project.use?.locale ?? config.use?.locale ?? '', /^en-(?:US|GB)$/, `${file}: ${project.name}`)
  }
})
