import { fork } from 'node:child_process'
import { makeMessage } from './message.ts'
import { runSession, type LoadOptions } from './session.ts'
import { mergeStats, newStats, summarise, type LoadSummary, type RawStats } from './stats.ts'

export const defaults: LoadOptions = {
  host: '127.0.0.1',
  port: 2525,
  conns: 50,
  msgs: 10,
  size: 2048,
  pipe: false,
  duration: 10,
  procs: 1,
  starttls: false,
  smtps: false,
  rcpts: 0,
  total: 0,
}

/** `key=value` arguments as in the research scripts: `port=2525 conns=50 pipe=1` */
export function parseLoadArgs(argv: string[]): LoadOptions & { out?: string } {
  const raw = Object.fromEntries(argv.map((a) => a.split('=') as [string, string]))
  const opt: LoadOptions & { out?: string } = { ...defaults }
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'out') opt.out = v
    else if (k === 'host') opt.host = v
    else if (k === 'pipe' || k === 'starttls' || k === 'smtps') opt[k] = v === '1' || v === 'true'
    else if (k in defaults) (opt as unknown as Record<string, number>)[k] = Number(v)
    else throw new Error(`smtpgen: unknown option ${k}`)
  }
  return opt
}

/**
 * this process's share of the sessions, relaunched until the duration ends or (`quota` > 0) this process has
 * started `quota` transactions
 */
export async function runShare(opt: LoadOptions, conns: number, quota = 0): Promise<RawStats> {
  const msg = makeMessage(opt.size)
  const stats = newStats()
  const start = performance.now()
  const deadline = start + opt.duration * 1000
  const limit = quota > 0 ? { left: quota } : undefined
  const loop = async () => {
    while (performance.now() <= deadline && (limit === undefined || limit.left > 0))
      await runSession(opt, msg, stats, deadline, limit)
  }
  await Promise.all(Array.from({ length: conns }, loop))
  stats.elapsed = (performance.now() - start) / 1000
  return stats
}

const workerFile = new URL('./worker.ts', import.meta.url)

/** spreads the sessions over `procs` processes so the generator is not the bottleneck */
export async function runLoad(opt: LoadOptions): Promise<{ opt: LoadOptions } & LoadSummary> {
  const share = Math.ceil(opt.conns / opt.procs)
  // `total` split exactly over the processes
  const quota = (i: number) => Math.floor(opt.total / opt.procs) + (i < opt.total % opt.procs ? 1 : 0)
  const parts =
    opt.procs === 1
      ? [await runShare(opt, share, opt.total)]
      : await Promise.all(
          Array.from(
            { length: opt.procs },
            (_, i) =>
              new Promise<RawStats>((resolve, reject) => {
                const child = fork(workerFile, [JSON.stringify({ opt, share, quota: quota(i) })])
                child.once('message', (m) => resolve(m as RawStats))
                child.once('error', reject)
              }),
          ),
        )
  return { opt, ...summarise(mergeStats(parts)) }
}
