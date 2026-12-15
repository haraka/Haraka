import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { changesetReleases, unreleasedChanges } from '../../tools/changeset-check.ts'
import { tmpDir, writeTree } from '../support/tmp.ts'

const manifest = (name: string, version: string, extra = {}) => JSON.stringify({ name, version, ...extra })

/** A repo of two published packages and a private one, committed as `base` */
function repo() {
  const root = tmpDir('changeset-check')
  writeTree(root, {
    'package.json': JSON.stringify({ private: true, workspaces: ['packages/*/*'] }),
    'packages/p/a/package.json': manifest('@x/a', '1.0.0-alpha.0'),
    'packages/p/a/src/index.ts': 'export {}\n',
    'packages/p/b/package.json': manifest('b', '1.0.0-alpha.0'),
    'packages/p/b/src/index.ts': 'export {}\n',
    'packages/p/private/package.json': manifest('private', '1.0.0', { private: true }),
    'packages/p/private/src/index.ts': 'export {}\n',
  })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git('init', '-q', '-b', 'v4')
  const commit = (files: Record<string, string> = {}) => {
    writeTree(root, files)
    git('add', '-A')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'c')
  }
  commit()
  const base = git('rev-parse', 'HEAD').trim()
  return { root, base, commit, check: () => unreleasedChanges(root, base) }
}

describe('unreleasedChanges', () => {
  it('names a published package whose src changed without a changeset', () => {
    const { commit, check } = repo()
    commit({
      'packages/p/a/src/index.ts': 'export const a = 1\n',
      'packages/p/b/src/index.ts': 'export const b = 1\n',
      'packages/p/private/src/index.ts': 'export const p = 1\n',
    })
    assert.deepEqual(check(), ['@x/a', 'b'])
  })

  it('ignores changes outside src, such as tests and the README', () => {
    const { commit, check } = repo()
    commit({ 'packages/p/a/test/a.test.ts': '', 'packages/p/a/README.md': 'a\n' })
    assert.deepEqual(check(), [])
  })

  it('a changeset added since the base covers each package it names', () => {
    const { commit, check } = repo()
    commit({
      'packages/p/a/src/index.ts': 'export const a = 1\n',
      'packages/p/b/src/index.ts': 'export const b = 1\n',
      '.changeset/one.md': '---\n"@x/a": patch\n---\n\nfix(a): one\n',
    })
    assert.deepEqual(check(), ['b'])
  })

  it('a changeset from before the base covers nothing', () => {
    const { root, commit } = repo()
    commit({ '.changeset/old.md': '---\nb: patch\n---\n\nold\n' })
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
    commit({ 'packages/p/b/src/index.ts': 'export const b = 1\n' })
    assert.deepEqual(unreleasedChanges(root, base), ['b'])
  })

  it('an empty changeset covers no package, also beside one that names another', () => {
    const { commit, check } = repo()
    commit({
      'packages/p/a/src/index.ts': 'export const a = 1\n',
      'packages/p/b/src/index.ts': 'export const b = 1\n',
      '.changeset/none.md': '---\n---\n\nrefactor\n',
      '.changeset/one.md': '---\nb: patch\n---\n\nfix(b): one\n',
    })
    assert.deepEqual(check(), ['@x/a'])
  })

  it('a release commit covers the packages whose version it changed', () => {
    const { commit, check } = repo()
    commit({
      'packages/p/a/src/index.ts': 'export const a = 1\n',
      'packages/p/a/package.json': manifest('@x/a', '1.0.0-alpha.1'),
    })
    assert.deepEqual(check(), [])
  })

  it('a new package needs no changeset for its first version', () => {
    const { commit, check } = repo()
    commit({ 'packages/p/c/package.json': manifest('c', '1.0.0'), 'packages/p/c/src/index.ts': 'export {}\n' })
    assert.deepEqual(check(), [])
  })

  it('a Markdown file without front matter or the config is no changeset', () => {
    const { commit, check } = repo()
    commit({
      'packages/p/a/src/index.ts': 'export const a = 1\n',
      '.changeset/README.md': '# Changesets\n',
      '.changeset/config.json': '{}\n',
    })
    assert.deepEqual(check(), ['@x/a'])
  })

  it('reads the changeset of the checked-out tree, also after a rename to .changeset/pre/', () => {
    const { root, commit, check } = repo()
    commit({
      'packages/p/a/src/index.ts': 'export const a = 1\n',
      '.changeset/pre/one.md': "---\n'@x/a': minor\n---\n\nx\n",
    })
    assert.ok(fs.existsSync(path.join(root, '.changeset/pre/one.md')))
    assert.deepEqual(check(), [])
  })
})

describe('changesetReleases', () => {
  it('reads the package names of the front matter, quoted or not', () => {
    assert.deepEqual(changesetReleases('---\n"@x/a": patch\nb: major\n\'c\': none\n---\n\nsummary: not a release\n'), [
      '@x/a',
      'b',
      'c',
    ])
  })

  it('is empty for an empty changeset and undefined without front matter', () => {
    assert.deepEqual(changesetReleases('---\n---\n'), [])
    assert.equal(changesetReleases('# notes\n'), undefined)
  })
})
