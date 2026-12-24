import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { missingFromBarrel } from '../../src/webmail/catalogs.ts'

const ROOT = path.join(import.meta.dirname, '../..')
const UI = path.join(ROOT, 'ui/admin-ui')

test('every admin namespace is imported by ui/admin-ui/catalogs.ts, so a language loads it before the app shows', () => {
  const found = fs.globSync(['ui/admin-ui/**/*.i18n.ts', 'src/admin-ui/**/*.i18n.ts'], { cwd: ROOT })
  assert.ok(found.length > 0)
  assert.deepEqual(
    missingFromBarrel(
      fs.readFileSync(path.join(UI, 'catalogs.ts'), 'utf8'),
      found.map((f) => path.relative(UI, path.join(ROOT, f)).split(path.sep).join('/')),
    ),
    [],
  )
})
