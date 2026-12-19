// Waits for the CI workflow's push run of the commit being released, and fails unless it succeeded.
//
// The release workflow starts from the same push as CI, in parallel; a reusable workflow cannot `needs` a run of
// another workflow, and workflow_run is not bound to a commit. So this finds the push run by its exact head SHA, waits
// for it, and lets the release go on only when that run succeeded. One run of the tests, not two.
import { execFileSync } from 'node:child_process'
import process from 'node:process'

export interface Target {
  sha: string
  repo: string
  branch: string
}

export interface Seams {
  /** Runs `gh` with the given arguments and returns stdout; throws on a non-zero exit. */
  gh: (args: string[], timeoutMs: number) => string
  sleep: (ms: number) => Promise<void>
  now: () => number
}

const FAILURES_IN_A_ROW = 5

interface Run {
  databaseId?: number
  status: string
  conclusion: string
  headSha: string
  event: string
  headBranch: string
}

export async function waitForCi(target: Target, budgetMs: number, seams: Seams): Promise<string> {
  const { sha, repo, branch } = target
  const deadline = seams.now() + budgetMs
  const left = () => deadline - seams.now()
  let failures = 0

  /** A `gh` call bounded by the time left; temporary API failures are retried within the deadline. */
  const call = async (args: string[]): Promise<string> => {
    for (;;) {
      if (left() <= 0) throw new Error(`the time allowed for CI ran out before: gh ${args.join(' ')}`)
      try {
        const out = seams.gh(args, left())
        failures = 0
        return out
      } catch (err) {
        if (++failures >= FAILURES_IN_A_ROW) throw err
        await seams.sleep(Math.min(5_000 * failures, left()))
      }
    }
  }

  // A pull request's run reports the PR tip as its head SHA; the same commit pushed to the release branch would match it
  // before the push run finished. Only push runs of the release branch count.
  const list = ['run', 'list', '--repo', repo, '--workflow', 'ci.yml', '--commit', sha, '--branch', branch]
  list.push('--event', 'push', '--json', 'databaseId', '--limit', '1')

  let id: number | undefined
  while (id === undefined) {
    id = (JSON.parse((await call(list)) || '[]') as Run[])[0]?.databaseId
    if (id !== undefined) break
    if (left() <= 0) throw new Error(`no CI push run found for ${sha} on ${branch} within the time allowed`)
    await seams.sleep(Math.min(15_000, left()))
  }

  for (;;) {
    const view = ['run', 'view', String(id), '--repo', repo, '--json', 'status,conclusion,headSha,event,headBranch']
    const run = JSON.parse(await call(view)) as Run
    if (run.status === 'completed') {
      const exact = run.headSha === sha && run.event === 'push' && run.headBranch === branch
      if (run.conclusion === 'success' && exact)
        return `CI push run ${id} for ${sha.slice(0, 8)} on ${branch} succeeded`
      throw new Error(`CI run ${id} for ${sha.slice(0, 8)} ended ${run.conclusion}; not releasing`)
    }
    if (left() <= 0) throw new Error(`CI run ${id} for ${sha} did not finish within the time allowed`)
    await seams.sleep(Math.min(20_000, left()))
  }
}

if (import.meta.main) {
  const { GITHUB_SHA: sha, GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: branch } = process.env
  if (!sha || !repo || !branch) throw new Error('GITHUB_SHA, GITHUB_REPOSITORY and GITHUB_REF_NAME must be set')
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
  if (!token) throw new Error('GH_TOKEN or GITHUB_TOKEN must be set')
  const minutes = Number(process.env.CI_WAIT_MINUTES ?? 45)
  console.log(
    await waitForCi({ sha, repo, branch }, minutes * 60_000, {
      gh: (args, timeout) =>
        execFileSync('gh', args, {
          encoding: 'utf8',
          env: { ...process.env, GH_TOKEN: token },
          timeout,
          killSignal: 'SIGKILL',
        }),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: Date.now,
    }),
  )
}
