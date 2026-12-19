// Waits for the CI workflow's run of the commit being released, and fails unless it succeeded.
//
// The release workflow starts from the same push as CI, in parallel; a reusable workflow cannot `needs` a run of
// another workflow, and workflow_run is not bound to a commit. So this finds the run by its exact head SHA, waits for
// it, and lets the release go on only when that run succeeded. One run of the tests, not two.
import { execFileSync } from 'node:child_process'
import process from 'node:process'

const sha = process.env.GITHUB_SHA
const repo = process.env.GITHUB_REPOSITORY
const timeoutMinutes = Number(process.env.CI_WAIT_MINUTES ?? 45)

const gh = (...args) =>
  execFileSync('gh', ['run', 'list', '--repo', repo, '--workflow', 'ci.yml', '--commit', sha, '--json', 'databaseId,status,conclusion', ...args], {
    encoding: 'utf8',
    env: { ...process.env, GH_TOKEN: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN },
  })

const deadline = Date.now() + timeoutMinutes * 60_000
let id
for (;;) {
  const runs = JSON.parse(gh() || '[]')
  // a re-run of the same commit has several attempts; `gh run list` shows the latest
  id = runs[0]?.databaseId
  if (id) break
  if (Date.now() > deadline) throw new Error(`no CI run found for ${sha} within ${timeoutMinutes} minutes`)
  await new Promise((r) => setTimeout(r, 15_000))
}

for (;;) {
  const run = JSON.parse(
    execFileSync('gh', ['run', 'view', String(id), '--repo', repo, '--json', 'status,conclusion'], {
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN },
    }),
  )
  if (run.status === 'completed') {
    if (run.conclusion === 'success') {
      console.log(`CI run ${id} for ${sha.slice(0, 8)} succeeded`)
      process.exit(0)
    }
    throw new Error(`CI run ${id} for ${sha.slice(0, 8)} ended ${run.conclusion}; not releasing`)
  }
  if (Date.now() > deadline) throw new Error(`CI run ${id} for ${sha} did not finish within ${timeoutMinutes} minutes`)
  await new Promise((r) => setTimeout(r, 20_000))
}
