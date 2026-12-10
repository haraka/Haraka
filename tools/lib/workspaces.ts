import fs from 'node:fs'
import path from 'node:path'

/** The workspace package directories, relative to `root`: the root package.json `workspaces` globs, sorted */
export function workspaceDirs(root = '.'): string[] {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { workspaces: string[] }
  return fs
    .globSync(manifest.workspaces, { cwd: root })
    .filter((dir) => fs.existsSync(path.join(root, dir, 'package.json')))
    .sort()
}
