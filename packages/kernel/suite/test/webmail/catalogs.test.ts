import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { barrelImports, missingFromBarrel } from '../../src/webmail/catalogs.ts'

const ROOT = path.join(import.meta.dirname, '../..')
const UI = path.join(ROOT, 'ui/webmail')

test('every webmail namespace is imported by ui/webmail/catalogs.ts, so a language loads it before it shows', () => {
  const found = fs.globSync(['ui/webmail/**/*.i18n.ts', 'src/webmail/**/*.i18n.ts'], { cwd: ROOT })
  assert.ok(found.length > 0)
  assert.deepEqual(
    missingFromBarrel(
      fs.readFileSync(path.join(UI, 'catalogs.ts'), 'utf8'),
      found.map((f) => path.relative(UI, path.join(ROOT, f)).split(path.sep).join('/')),
    ),
    [],
  )
})

test('the check reads side-effect imports and names the file that is left out', () => {
  const barrel =
    "// a comment about './old.i18n.ts'\nimport './a.i18n.ts'\nimport \"../../src/webmail/b.i18n.ts\"\nimport { x } from './c.i18n.ts'\n"
  assert.deepEqual(barrelImports(barrel), ['./a.i18n.ts', '../../src/webmail/b.i18n.ts'])
  assert.deepEqual(
    missingFromBarrel(barrel, ['a.i18n.ts', '../../src/webmail/b.i18n.ts', 'c.i18n.ts', 'sub/d.i18n.ts']),
    ['c.i18n.ts', 'sub/d.i18n.ts'],
  )
})
