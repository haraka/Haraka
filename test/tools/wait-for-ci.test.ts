import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { type Seams, waitForCi } from '../../tools/wait-for-ci.ts'

const target = { sha: 'a'.repeat(40), repo: 'haraka/Haraka', branch: 'v4' }
const MINUTE = 60_000

const exact = { status: 'completed', conclusion: 'success', headSha: target.sha, event: 'push', headBranch: 'v4' }

/** GitHub as the gate sees it: `runs` answers the list call, `view` answers each poll in turn. */
function github(runs: unknown[], view: (poll: number) => unknown, failEvery = 0): Seams & { clock: number } {
  let polls = 0
  let calls = 0
  const seams = {
    clock: 0,
    now: () => seams.clock,
    sleep: async (ms: number) => {
      seams.clock += ms
    },
    gh: (args: string[]) => {
      if (failEvery && ++calls % failEvery === 0) throw new Error('HTTP 502')
      if (args[1] === 'list') return JSON.stringify(runs)
      return JSON.stringify(view(polls++))
    },
  }
  return seams
}

describe('waitForCi', () => {
  it('releases when the push run of this commit and branch succeeded', async () => {
    const out = await waitForCi(
      target,
      45 * MINUTE,
      github([{ databaseId: 7 }], () => exact),
    )
    assert.match(out, /succeeded/)
  })

  it('waits for a run that is still going, then releases', async () => {
    const seams = github([{ databaseId: 7 }], (poll) =>
      poll < 3 ? { ...exact, status: 'in_progress', conclusion: '' } : exact,
    )
    await waitForCi(target, 45 * MINUTE, seams)
    assert.ok(seams.clock >= 60_000)
  })

  it('waits for the run to appear', async () => {
    const seams = github([], () => exact)
    await assert.rejects(waitForCi(target, 2 * MINUTE, seams), /time allowed/)
    assert.ok(seams.clock >= 2 * MINUTE)
  })

  for (const conclusion of ['failure', 'cancelled']) {
    it(`blocks the release when CI ${conclusion}`, async () => {
      await assert.rejects(
        waitForCi(
          target,
          45 * MINUTE,
          github([{ databaseId: 7 }], () => ({ ...exact, conclusion })),
        ),
        /not releasing/,
      )
    })
  }

  for (const [name, mismatch] of [
    ['another commit', { headSha: 'b'.repeat(40) }],
    ['a pull request', { event: 'pull_request' }],
    ['another branch', { headBranch: 'main' }],
  ] as const) {
    it(`blocks the release when the successful run is for ${name}`, async () => {
      await assert.rejects(
        waitForCi(
          target,
          45 * MINUTE,
          github([{ databaseId: 7 }], () => ({ ...exact, ...mismatch })),
        ),
        /not releasing/,
      )
    })
  }

  it('blocks the release when CI does not finish in time', async () => {
    const running = { ...exact, status: 'in_progress', conclusion: '' }
    await assert.rejects(
      waitForCi(
        target,
        3 * MINUTE,
        github([{ databaseId: 7 }], () => running),
      ),
      /time allowed/,
    )
  })

  it('rides out a temporary API failure', async () => {
    const out = await waitForCi(
      target,
      45 * MINUTE,
      github([{ databaseId: 7 }], () => exact, 2),
    )
    assert.match(out, /succeeded/)
  })

  it('gives up when the API keeps failing', async () => {
    await assert.rejects(
      waitForCi(
        target,
        45 * MINUTE,
        github([{ databaseId: 7 }], () => exact, 1),
      ),
      /HTTP 502/,
    )
  })
})
