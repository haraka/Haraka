import { writeFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { login, reset } from './support.ts'

test('10,000 messages: virtual list keeps the DOM small; frame times reported', async ({ page, request }) => {
  test.setTimeout(120_000)
  await reset(request, 10_000)
  const t0 = Date.now()
  await login(page)
  const firstPaintMs = Date.now() - t0
  await expect
    .poll(() => page.evaluate(() => (document.querySelector('.spacer') as HTMLElement).offsetHeight))
    .toBeGreaterThan(0)
  const total = await page.evaluate(
    () => Number.parseInt(getComputedStyle(document.querySelector('.spacer') as HTMLElement).height, 10) / 64,
  )
  expect(total).toBeGreaterThan(5000)
  // Scroll the whole list in steps, one per animation frame, and time each frame.
  const frames = await page.evaluate(async () => {
    const list = document.querySelector('.list') as HTMLElement
    const times: number[] = []
    const domRows: number[] = []
    let last = performance.now()
    const step = list.clientHeight / 2
    while (list.scrollTop + list.clientHeight < list.scrollHeight - 1) {
      list.scrollTop += step
      await new Promise((r) => requestAnimationFrame(r))
      const now = performance.now()
      times.push(now - last)
      last = now
      domRows.push(list.querySelectorAll('.row').length)
    }
    return { times, maxRows: Math.max(...domRows) }
  })
  const sorted = [...frames.times].sort((a, b) => a - b)
  const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? 0
  const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0
  const fps = 1000 / (frames.times.reduce((a, b) => a + b, 0) / frames.times.length)
  // Rows exist only near the viewport, whatever the list length.
  expect(frames.maxRows).toBeLessThan(80)
  // The last page loads on demand.
  await expect(page.locator('.row:not(.placeholder)').last()).toBeVisible()
  const result = { total, frames: frames.times.length, p50, p95, fps, maxRows: frames.maxRows, firstPaintMs }
  writeFileSync(new URL('../test-results/perf.json', import.meta.url), JSON.stringify(result, null, 2))
  // Frame times depend on the machine and its load, so they are reported, not asserted (60 fps is 16.7 ms a frame).
  test.info().annotations.push({ type: 'perf', description: JSON.stringify(result) })
})
