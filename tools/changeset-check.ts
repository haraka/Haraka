import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { workspaceDirs } from './lib/workspaces.ts'

/**
 * CI's changeset check (docs/dev/publishing.md): every published package whose `src/` changed since a base commit has a
 * release coming, so no change reaches the branch that no release would publish.
 */

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n?---/
const RELEASE = /^\s*(["']?)(.+?)\1\s*:\s*(?:major|minor|patch|none)\s*$/gm

/** The package names a changeset file releases; `undefined` for Markdown without front matter, which is no changeset */
export function changesetReleases(text: string): string[] | undefined {
  const front = FRONT_MATTER.exec(text)
  if (!front) return undefined
  return [...(front[1] as string).matchAll(RELEASE)].map((m) => m[2] as string)
}

/**
 * The published workspaces whose `src/` changed since `base` with no release coming: no changeset added since `base`
 * names them and their version did not change. An empty changeset (`npx changeset add --empty`) states that the
 * changes need no release.
 */
export function unreleasedChanges(root: string, base: string): string[] {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  const lines = (text: string) => text.split('\n').filter(Boolean)
  const since = `${base}...HEAD`
  const changed = lines(git('diff', '--name-only', since))
  const named = new Set<string>()
  for (const file of lines(git('diff', '--name-only', '--diff-filter=A', since, '--', '.changeset/'))) {
    if (!file.endsWith('.md')) continue
    const releases = changesetReleases(fs.readFileSync(path.join(root, file), 'utf8'))
    if (releases?.length === 0) return []
    for (const name of releases ?? []) named.add(name)
  }
  const versionAt = (file: string): string | undefined => {
    try {
      return JSON.parse(git('show', `${base}:${file}`)).version
    } catch {
      return undefined
    }
  }
  const missing: string[] = []
  for (const dir of workspaceDirs(root)) {
    const file = `${dir}/package.json`
    const { name, version, private: unpublished } = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))
    if (unpublished || named.has(name) || versionAt(file) !== version) continue
    if (changed.some((f) => f.startsWith(`${dir}/src/`))) missing.push(name)
  }
  return missing.sort()
}

// CI runs it as a script, which the coverage run does not measure
/* node:coverage ignore next 7 */
if (import.meta.main) {
  const base = process.argv[2] ?? 'origin/v4'
  const missing = unreleasedChanges('.', base)
  for (const name of missing)
    process.stdout.write(`::error::${name}: src/ changed since ${base} without a changeset (docs/dev/publishing.md)\n`)
  if (missing.length) process.exitCode = 1
}
