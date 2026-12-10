import fsp from 'node:fs/promises'
import path from 'node:path'
import { createPackBlobStore } from './store.ts'

/**
 * Moves the index aside and opens the directory again: every segment file is then unindexed and adopted, so the
 * index is rebuilt from the records. Blobs deleted but not yet compacted come back; the next sweep removes them.
 * Run it with every process that uses the directory stopped.
 */
export async function rebuildPackIndex(dir: string): Promise<string> {
  const aside = path.join(dir, `index.sqlite.broken-${Date.now()}`)
  await fsp.mkdir(aside)
  for (const name of await fsp.readdir(dir))
    if (name.startsWith('index.sqlite') && !name.includes('.broken-'))
      await fsp.rename(path.join(dir, name), path.join(aside, name))
  await (await createPackBlobStore({ dir })).close()
  return aside
}

const USAGE = `usage: haraka blob verify|repair|rebuild <dir>

verify is read-only; repair and rebuild need every other process using the directory stopped.`

export async function packCli(argv: readonly string[]): Promise<{ code: number; output: string }> {
  const [command, dir] = argv
  if (command === '-h' || command === '--help') return { code: 0, output: USAGE }
  if (!dir || !['verify', 'repair', 'rebuild'].includes(command as string)) return { code: 2, output: USAGE }
  if (command === 'rebuild') return { code: 0, output: `index rebuilt; old index in ${await rebuildPackIndex(dir)}` }
  const store = await createPackBlobStore({ dir })
  try {
    const report = command === 'verify' ? await store.verify() : (await store.repair()).after
    const lines = [
      `blobs ${report.blobs}, ${report.liveBytes} bytes in ${report.segments} segments of ${report.segmentBytes} bytes`,
      ...report.problems.map((p) => `${p.code}: ${p.detail}`),
    ]
    return { code: report.problems.length ? 1 : 0, output: lines.join('\n') }
  } finally {
    await store.close()
  }
}

if (import.meta.main) {
  const { code, output } = await packCli(process.argv.slice(2))
  process.stdout.write(`${output}\n`)
  process.exitCode = code
}
