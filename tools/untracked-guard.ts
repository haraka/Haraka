import { execFileSync } from 'node:child_process'
import { runInherit, type Runner } from './lib/process.ts'

/** Untracked, non-ignored files under the working tree (`git status` porcelain `??` entries). */
export function untracked(cwd = process.cwd()): Set<string> {
  const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd, encoding: 'utf8' })
  return new Set(
    out
      .split('\n')
      .filter((l) => l.startsWith('?? '))
      .map((l) => l.slice(3)),
  )
}

/**
 * Runs `command` and fails when it leaves new untracked files: tests must write only to temp dirs they remove,
 * and a stray file would otherwise be committed by the next `git add -A`.
 */
export async function runClean(
  command: string,
  args: string[],
  run: Runner = runInherit,
  list: () => Set<string> = untracked,
): Promise<{ code: number; left: string[] }> {
  const before = list()
  const code = await run(command, args)
  const left = [...list()].filter((f) => !before.has(f)).sort()
  return { code: code !== 0 ? code : left.length > 0 ? 1 : 0, left }
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  if (command === undefined) throw new Error('usage: node tools/untracked-guard.ts <command> [args...]')
  const { code, left } = await runClean(command, args)
  for (const f of left) process.stderr.write(`untracked file left by the run: ${f}\n`)
  process.exitCode = code
}
