import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { parse } from 'yaml'

const workflow = (name: string) =>
  parse(fs.readFileSync(path.join(import.meta.dirname, '..', '.github', 'workflows', name), 'utf8'))

test('CI runs on pushes and pull requests to the branch releases are made from', () => {
  const ci = workflow('ci.yml')
  const releaseBranches = workflow('release.yml').on.push.branches
  assert.deepEqual(ci.on.push?.branches, releaseBranches)
  assert.deepEqual(ci.on.pull_request?.branches, releaseBranches)
})
