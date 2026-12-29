import assert from 'node:assert/strict'
import { it } from 'node:test'

/**
 * A known bug: the test asserts the correct behaviour and must fail today. It goes red when the bug is fixed, as a
 * Playwright `test.fail(true, ...)` does; then replace `bug(...)` by `it(...)`.
 */
export function bug(id: string, what: string, body: () => unknown | Promise<unknown>): void {
  it(`BUG ${id}: ${what}`, async () => {
    let error: unknown
    try {
      await body()
    } catch (e) {
      error = e
    }
    assert.ok(error !== undefined, `BUG ${id} is fixed: turn bug() into it()`)
    if (process.env.IDN_BUG_DEBUG)
      console.log(`  [BUG ${id}] ${String(error).split('\n').slice(0, 3).join(' ').slice(0, 260)}`)
    // only a failed assertion is the bug; any other error is a mistake in the test
    assert.ok(error instanceof assert.AssertionError, `BUG ${id}: the test broke instead of failing: ${error}`)
  })
}
