import path from 'node:path'
import { parseArgs } from 'node:util'
import { parseDuration } from './duration.ts'
import type { NemesisMode } from './nemesis-plan.ts'
import { runSmtpKill9 } from './run/smtp-kill9.ts'

const USAGE = `usage: npm run jepsen:local -- --test smtp-kill9 [--seed 1] [--duration 60s] [--workers 4]
         [--nemesis kill9|pause|mixed] [--queue fs|sqlite] [--direct-local] [--settle 60s]
         [--strict-duplicates] [--out <dir>] [--keep-data]

tests:
  smtp-kill9   SMTP producers against a real single-process haraka; kill -9 / SIGSTOP it; every 250 must be readable
               over IMAP after recovery (exit 0: valid, 1: invalid, 2: the run itself failed)
`

const NEMESES = ['kill9', 'pause', 'mixed']

export async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      test: { type: 'string' },
      seed: { type: 'string', default: '1' },
      duration: { type: 'string', default: '60s' },
      workers: { type: 'string', default: '4' },
      nemesis: { type: 'string', default: 'kill9' },
      queue: { type: 'string', default: 'fs' },
      'direct-local': { type: 'boolean', default: false },
      settle: { type: 'string', default: '60s' },
      'strict-duplicates': { type: 'boolean', default: false },
      out: { type: 'string' },
      'keep-data': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  })
  if (values.help || values.test !== 'smtp-kill9') {
    process.stderr.write(USAGE)
    return values.help ? 0 : 2
  }
  if (!NEMESES.includes(values.nemesis as string) || !['fs', 'sqlite'].includes(values.queue as string)) {
    process.stderr.write(USAGE)
    return 2
  }
  const seed = Number(values.seed)
  const out =
    values.out ??
    path.join('.work', 'jepsen', `${values.test}-seed${seed}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  const { result } = await runSmtpKill9({
    seed,
    durationMs: parseDuration(values.duration as string),
    workers: Number(values.workers),
    nemesis: values.nemesis as NemesisMode,
    queue: values.queue as 'fs' | 'sqlite',
    directLocal: values['direct-local'] as boolean,
    settleMs: parseDuration(values.settle as string),
    strictDuplicates: values['strict-duplicates'] as boolean,
    out: path.resolve(out),
    keepData: values['keep-data'] as boolean,
    log: (line) => process.stdout.write(`${line}\n`),
  })
  process.stdout.write(`artifacts: ${path.resolve(out)}\n`)
  return result.verdict === 'invalid' ? 1 : 0
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2)).catch((err: Error) => {
    process.stderr.write(`${err.stack ?? err.message}\n`)
    return 2
  })
}
