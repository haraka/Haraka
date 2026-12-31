import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

/** Every `exports` subpath of package.json is listed under "Internal subpaths" in the README, so none becomes public by accident. */

const dir = path.join(import.meta.dirname, '..')
const exportKeys = Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).exports as object)
const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8')

function listed(): string[] {
  const section = /^### Internal subpaths\n([\s\S]*?)(?=^#{1,3} )/m.exec(readme)?.[1] ?? ''
  return [...section.matchAll(/^- `haraka(\/[^`]+)`/gm)].map((m) => `.${m[1]}`)
}

describe('package.json exports', () => {
  it('the root is the one public entry; every other key is listed as internal', () => {
    const internal = exportKeys.filter((key) => key !== '.')
    assert.deepEqual(listed().sort(), internal.sort())
  })
})
