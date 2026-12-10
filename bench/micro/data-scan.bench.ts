import { bench, group, report, do_not_optimize } from './harness.ts'

// 05 §4.5: finding the end of DATA with Buffer.indexOf versus a v3-style line loop
const body = Buffer.from(`${`${'x'.repeat(76)}\r\n`.repeat(1300)}.\r\n`)
const eod = Buffer.from('\r\n.\r\n')

group('end of DATA, 100 KB', () => {
  bench('Buffer.indexOf', () => do_not_optimize(body.indexOf(eod)))
  bench('line loop', () => {
    let start = 0
    for (;;) {
      const nl = body.indexOf(10, start)
      if (nl < 0) return do_not_optimize(-1)
      if (body.subarray(start, nl + 1).toString('latin1') === '.\r\n') return do_not_optimize(start)
      start = nl + 1
    }
  })
})

if (import.meta.main) await report()
