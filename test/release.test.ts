import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import { workspaceDirs } from '../tools/lib/workspaces.ts'
import { tmpDir, writeTree } from './support/tmp.ts'

const ROOT = path.join(import.meta.dirname, '..')
const CHANGESET = path.join(ROOT, 'node_modules', '@changesets', 'cli', 'bin.js')

const read = (root: string, file: string): string => fs.readFileSync(path.join(root, file), 'utf8')

function versions(root: string): Map<string, string> {
  return new Map(
    workspaceDirs(root).map((ws) => {
      const { name, version } = JSON.parse(read(root, `${ws}/package.json`))
      return [name, version]
    }),
  )
}

/** The workspaces `changeset version` releases with `changeset` pending, run on a copy of the manifests */
async function release(changeset: string): Promise<Record<string, string>> {
  const dir = tmpDir('release')
  writeTree(dir, {
    'package.json': read(ROOT, 'package.json'),
    // how changesets tells an npm workspace
    'package-lock.json': read(ROOT, 'package-lock.json'),
    '.changeset/config.json': read(ROOT, '.changeset/config.json'),
    '.changeset/pre.json': read(ROOT, '.changeset/pre.json'),
    '.changeset/next.md': changeset,
    ...Object.fromEntries(workspaceDirs(ROOT).map((ws) => [`${ws}/package.json`, read(ROOT, `${ws}/package.json`)])),
  })
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'))
  await promisify(execFile)(process.execPath, [CHANGESET, 'version'], { cwd: dir })
  const before = versions(ROOT)
  return Object.fromEntries([...versions(dir)].filter(([name, version]) => before.get(name) !== version))
}

const nextAlpha = (name: string): string =>
  (versions(ROOT).get(name) as string).replace(/-alpha\.(\d+)$/, (_, n) => `-alpha.${Number(n) + 1}`)

describe('changeset version', () => {
  it('releases a changed library and what depends on it at their next alpha, not the add-ons beside it', async () => {
    const released = await release('---\n"@haraka/smtp": patch\n---\n\nfix\n')
    const names = ['@haraka/sieve', '@haraka/smtp', 'haraka', 'haraka-suite']
    assert.deepEqual(released, Object.fromEntries(names.map((name) => [name, nextAlpha(name)])))
  })

  it('releases haraka-suite with haraka, and no add-on that takes haraka as a peer', async () => {
    assert.deepEqual(Object.keys(await release('---\nharaka: minor\n---\n\nfeat\n')).sort(), ['haraka', 'haraka-suite'])
  })
})
