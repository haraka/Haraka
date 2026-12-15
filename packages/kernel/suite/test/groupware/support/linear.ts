import assert from 'node:assert/strict'

/**
 * Asserts that `work(4n)` takes about four times `work(n)`, not sixteen: a ratio holds on a loaded machine where a
 * fixed time limit does not. The slack absorbs a GC pause in the larger run.
 */
export function assertLinear(work: (n: number) => void, n: number, message: string): void {
  const time = (size: number) => {
    const started = performance.now()
    work(size)
    return performance.now() - started
  }
  const small = time(n)
  const large = time(4 * n)
  assert.ok(
    large < 8 * small + 500,
    `${message}: ${Math.round(small)} ms for ${n}, ${Math.round(large)} ms for ${4 * n}`,
  )
}
