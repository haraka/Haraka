import { EventWal } from '../../../src/bulk-events/wal.ts'

/** `<dir> <lines>`: appends `lines` lines to a log that writes only after a minute, then dies of an uncaught exception. */
const [dir, count] = process.argv.slice(2) as [string, string]
const wal = await EventWal.open({
  dir,
  segmentBytes: 1 << 20,
  maxBytes: 1 << 24,
  fsyncMs: 0,
  writeMs: 60_000,
  readers: ['a'],
})
for (let i = 0; i < Number(count); i++) wal.append(`{"n":${i}}\n`)
throw new Error('crash')
