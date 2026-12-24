import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

// AGENTS.md is the Haraka family's shared file; its docs/ paths name files in other repos.
const SHARED = new Set(['AGENTS.md'])
// verbatim copies of other projects' files (a v3 config/), whose docs/ paths are theirs
const COPIED = /(^|\/)test\/fixtures\//
// builds a throwaway docs/ tree in a temp directory: its docs/ paths are fixtures, not repo files
const TEMP_TREES = new Set(['test/tools/docs-l10n.test.ts'])
const TEXT = /\.(md|ts|tsx|js|cjs|mjs|json|jsonc|ya?ml|sh|ini|lua)$|(^|\/)(services|Dockerfile)$/

const root = path.resolve(import.meta.dirname, '..')
const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter(
    (f) => TEXT.test(f) && !SHARED.has(f) && !COPIED.test(f) && !TEMP_TREES.has(f) && fs.existsSync(path.join(root, f)),
  )

/** A path in the repo; docs/fr-CA/<p> also counts while the twin is unwritten, as long as docs/<p> exists. */
function exists(target: string): boolean {
  if (fs.existsSync(path.join(root, target))) return true
  const twin = target.match(/^docs\/fr-CA(\/.*)?$/)
  return twin !== null && fs.existsSync(path.join(root, 'docs', twin[1] ?? ''))
}

/** Paths a file points at: `docs/...` from the repo root anywhere, relative Markdown links in `.md` files. */
function targets(file: string, text: string): string[] {
  const found = [...text.matchAll(/(?<![\w./@-])docs\/[\w./-]*[\w/]/g)].map((m) => m[0])
  if (file.endsWith('.md')) {
    for (const [, link] of text.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
      if (link && !/^[a-z][a-z0-9+.-]*:/i.test(link)) found.push(path.join(path.dirname(file), link))
    }
  }
  return found
}

test('no Markdown file names a path in a home directory', () => {
  const local = execFileSync('git', ['ls-files', '*.md'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((f) => f && fs.existsSync(path.join(root, f)))
    .filter((f) => /\/(Users|home)\/[\w.-]+\//.test(fs.readFileSync(path.join(root, f), 'utf8')))
  assert.deepEqual(local, [])
})

test('every docs/ path and relative Markdown link points at a file in the repo', () => {
  const missing = files.flatMap((file) =>
    targets(file, fs.readFileSync(path.join(root, file), 'utf8'))
      .filter((target) => !exists(target))
      .map((target) => `${file}: ${target}`),
  )
  assert.deepEqual(missing, [])
})
