import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { parse } from 'yaml'
import { tmpDir } from './support/tmp.ts'

const workflowsDir = path.join(import.meta.dirname, '..', '.github', 'workflows')
const workflow = (name: string) => parse(fs.readFileSync(path.join(workflowsDir, name), 'utf8'))

interface Step {
  readonly id?: string
  readonly uses?: string
  readonly run?: string
  readonly if?: string
  readonly with?: Record<string, string>
}

test('CI runs on pushes and pull requests to the branch releases are made from', () => {
  const ci = workflow('ci.yml')
  const releaseBranches = workflow('release.yml').on.push.branches
  assert.deepEqual(ci.on.push?.branches, releaseBranches)
  assert.deepEqual(ci.on.pull_request?.branches, releaseBranches)
})

test('the upgrade tests run in a job of their own on Node 24, outside npm run ci and npm test', () => {
  const job = workflow('ci.yml').jobs.upgrade
  const steps: Step[] = job.steps
  assert.equal(steps.find((s) => s.uses?.startsWith('actions/setup-node@'))?.with?.['node-version'], '24')
  assert.equal(steps.at(-1)?.run, 'npm run test:upgrade')
  const { scripts } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'))
  const upgrade = fs.globSync('test/upgrade/*.upgrade.ts', { cwd: path.join(import.meta.dirname, '..') })
  assert.ok(upgrade.length > 0)
  for (const file of upgrade) {
    assert.ok(!path.matchesGlob(file, 'test/**/*.test.ts'), file)
  }
  assert.doesNotMatch(scripts.ci, /test:upgrade/)
  assert.match(scripts['test:upgrade'], /'test\/upgrade\/\*\.upgrade\.ts'/)
})

test('every action is pinned by major version', () => {
  for (const name of fs.readdirSync(workflowsDir)) {
    for (const [jobName, job] of Object.entries<{ steps?: Step[] }>(workflow(name).jobs)) {
      for (const { uses } of job.steps ?? []) {
        if (uses) assert.match(uses, /^[\w.-]+\/[\w.-]+(\/[\w.-]+)*@v\d+$/, `${name} ${jobName}: ${uses}`)
      }
    }
  }
})

const imageJob = () => workflow('release.yml').jobs.docker

// runs the tags step the way a runner does: bash -e, in the checkout of the release tag
async function imageTags(ref: string, env: Record<string, string>) {
  const repo = tmpDir('image-tags')
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: repo })
  await git('init', '-q', '-b', 'v4')
  await git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'release')
  for (const tag of ['v4.0.0-alpha.1', 'v4.1.0', 'haraka@4.0.0-alpha.4', '@haraka/smtp@4.0.0-alpha.4'])
    await git('tag', tag)
  const output = path.join(repo, 'output')
  const step: Step = imageJob().steps.find((s: Step) => s.id === 'tags')
  await promisify(execFile)('bash', ['-e', '-c', step.run ?? ''], {
    cwd: repo,
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, TAG: ref, DOCKERHUB_IMAGE: '', ...env },
  })
  const tags = /tags<<(\w+)\n([\s\S]*?)\n\1\n/.exec(fs.readFileSync(output, 'utf8'))
  return tags?.[2]?.split('\n')
}

test('image tags: <version> and next for a prerelease, <version>, the major and latest for a release', async () => {
  assert.deepEqual(await imageTags('v4.0.0-alpha.1', {}), [
    'ghcr.io/haraka/haraka:4.0.0-alpha.1',
    'ghcr.io/haraka/haraka:next',
  ])
  assert.deepEqual(await imageTags('v4.1.0', { DOCKERHUB_IMAGE: 'haraka/haraka' }), [
    'ghcr.io/haraka/haraka:4.1.0',
    'ghcr.io/haraka/haraka:4',
    'ghcr.io/haraka/haraka:latest',
    'haraka/haraka:4.1.0',
    'haraka/haraka:4',
    'haraka/haraka:latest',
  ])
})

test("image tags: haraka's changesets tag, haraka@<version>", async () => {
  assert.deepEqual(await imageTags('haraka@4.0.0-alpha.4', {}), [
    'ghcr.io/haraka/haraka:4.0.0-alpha.4',
    'ghcr.io/haraka/haraka:next',
  ])
})

test("image tags: a dispatch for a branch, an unknown tag or another package's tag pushes nothing", async () => {
  // the v4 branch would otherwise be pushed as :4 and :latest
  for (const ref of ['v4', 'v9.9.9', '@haraka/smtp@4.0.0-alpha.4']) {
    await assert.rejects(imageTags(ref, {}), (err: { stdout: string }) =>
      err.stdout.includes(`::error::${ref} is not a release tag`),
    )
  }
})

test('the image is built after a publish or on dispatch, for amd64 and arm64, with provenance and an SBOM', () => {
  const release = workflow('release.yml')
  const job = imageJob()
  assert.ok(release.on.workflow_dispatch.inputs.tag.required)
  assert.deepEqual(job.needs, ['release', 'publish'])
  assert.equal(job.permissions.packages, 'write')
  const steps: Step[] = job.steps
  const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'))
  assert.match(checkout?.with?.ref ?? '', /\benv\.TAG\b/)
  const logins = steps.filter((s) => s.uses?.startsWith('docker/login-action@'))
  assert.deepEqual(
    logins.map((s) => [s.with?.registry, s.if]),
    [
      ['ghcr.io', undefined],
      [undefined, "env.DOCKERHUB_IMAGE != ''"],
    ],
  )
  const build = steps.find((s) => s.uses?.startsWith('docker/build-push-action@'))?.with
  assert.equal(build?.platforms, 'linux/amd64,linux/arm64')
  assert.equal(build?.push, true)
  assert.equal(build?.sbom, true)
  assert.equal(build?.provenance, 'mode=max')
  assert.match(build?.tags ?? '', /\bsteps\.tags\.outputs\.tags\b/)
})

test('the image smoke test runs when the Dockerfile, compose.yaml, an image workflow or a dependency changes', () => {
  const docker = workflow('docker.yml')
  const releaseBranches = workflow('release.yml').on.push.branches
  for (const event of ['push', 'pull_request']) {
    assert.deepEqual(docker.on[event].branches, releaseBranches)
    for (const file of [
      'packages/kernel/suite/docker/Dockerfile',
      'packages/kernel/suite/docker/compose.yaml',
      'packages/kernel/suite/docker/entrypoint.sh',
      'conformance/admin/docker/smoke.ts',
      '.dockerignore',
      '.github/workflows/docker.yml',
      '.github/workflows/release.yml',
      'package-lock.json',
    ]) {
      assert.ok(
        docker.on[event].paths.some((glob: string) => path.matchesGlob(file, glob)),
        `${event}: ${file}`,
      )
    }
  }
})

test('the Docker Hub overview is published from DOCKERHUB.md when it changes, only with a Docker Hub image', () => {
  const readme = workflow('dockerhub-readme.yml')
  const file = 'packages/kernel/suite/docker/DOCKERHUB.md'
  assert.deepEqual(readme.on.push.branches, workflow('release.yml').on.push.branches)
  assert.ok(readme.on.push.paths.includes(file))
  assert.ok(readme.on.push.paths.includes('.github/workflows/dockerhub-readme.yml'))
  assert.ok('workflow_dispatch' in readme.on)
  const [job] = Object.values<{ if: string; steps: Step[] }>(readme.jobs)
  assert.equal(job?.if, "vars.DOCKERHUB_IMAGE != ''")
  const update = job?.steps.find((s) => s.uses?.startsWith('peter-evans/dockerhub-description@'))?.with
  assert.match(update?.repository ?? '', /\bvars\.DOCKERHUB_IMAGE\b/)
  assert.equal(update?.['readme-filepath'], file)
  // Docker Hub's limits; the action truncates past them
  assert.ok(Buffer.byteLength(update?.['short-description'] ?? '') <= 100)
  const overview = fs.readFileSync(path.join(import.meta.dirname, '..', file), 'utf8')
  assert.ok(Buffer.byteLength(overview) <= 25_000)
  // Docker Hub resolves no relative link
  for (const [, url] of overview.matchAll(/\]\(([^)]*)\)/g)) assert.match(url ?? '', /^https:\/\//)
})

test('the image smoke test skips a change to the Docker Hub overview alone', () => {
  const docker = workflow('docker.yml')
  for (const event of ['push', 'pull_request']) {
    assert.ok(docker.on[event].paths.includes('!packages/kernel/suite/docker/DOCKERHUB.md'), event)
  }
})
