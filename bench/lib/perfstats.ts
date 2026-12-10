import fs from 'node:fs'
import path from 'node:path'

/** one line of stats-<pid>.jsonl, written once a second inside the server under test (05 §8.4 item 4) */
export interface Sample {
  t: number
  pid: number
  user_ms: number
  sys_ms: number
  rss: number
  eld_p99_ms: number
}

export function readSamples(dir: string): Sample[] {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => /^stats-\d+\.jsonl$/.test(f))
    .flatMap((f) =>
      fs
        .readFileSync(path.join(dir, f), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Sample),
    )
    .sort((a, b) => a.t - b.t)
}

export interface ServerUsage {
  samples: number
  cpu_ms: number
  rss_max_mb: number
  /** ELD p99 with the 10 ms sampling resolution subtracted (05 §1) */
  eld_p99_ms: number
}

/** usage over the samples taken in (from, to]: each sample covers the second before its timestamp */
export function usageBetween(samples: Sample[], from: number, to: number): ServerUsage {
  const inWindow = samples.filter((s) => s.t > from && s.t <= to)
  const rssByPid = new Map<number, number>()
  for (const s of inWindow) rssByPid.set(s.pid, Math.max(rssByPid.get(s.pid) ?? 0, s.rss))
  return {
    samples: inWindow.length,
    cpu_ms: inWindow.reduce((sum, s) => sum + s.user_ms + s.sys_ms, 0),
    rss_max_mb: [...rssByPid.values()].reduce((a, b) => a + b, 0) / 2 ** 20,
    eld_p99_ms: Math.max(0, ...inWindow.map((s) => s.eld_p99_ms - 10)),
  }
}

/** the last RSS of each process before `at`, summed */
export function rssAt(samples: Sample[], at: number): number {
  const last = new Map<number, number>()
  for (const s of samples) if (s.t <= at) last.set(s.pid, s.rss)
  return [...last.values()].reduce((a, b) => a + b, 0)
}
