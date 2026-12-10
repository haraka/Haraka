import path from 'node:path'
import { parseArgs } from 'node:util'
import { commandSystem } from '../lib/system.ts'
import { imapModelSpec } from '../model/imap.ts'
import { runModel } from '../model/run.ts'
import type { Writer } from '../../tools/lib/process.ts'

const server = path.join(import.meta.dirname, 'server.ts')

/** the 08 §6.1 store invariants (model/imap.ts) against server.ts; each case gets a fresh data directory */
export function serverModelSpec(store: 'sqlite' | 'memory', maxSteps: number) {
  const start = commandSystem((dir) => ({
    command: process.execPath,
    args: [
      server,
      '--port',
      '0',
      '--lmtp-port',
      '0',
      '--store',
      store,
      '--data',
      dir,
      '--users',
      'alice:a',
      '--level',
      'warn',
    ],
  }))
  return imapModelSpec(start, { user: 'alice', pass: 'a', rcpt: 'alice@example.org' }, maxSteps)
}

/** usage: node conformance/imap/model.ts [--runs 200] [--steps 30] [--seed 1] [--store sqlite|memory] */
export async function main(argv: string[], out: Writer = process.stdout): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      runs: { type: 'string', default: '200' },
      steps: { type: 'string', default: '30' },
      seed: { type: 'string' },
      store: { type: 'string', default: 'sqlite' },
    },
  })
  const started = Date.now()
  try {
    await runModel(serverModelSpec(values.store === 'memory' ? 'memory' : 'sqlite', Number(values.steps)), {
      numRuns: Number(values.runs),
      ...(values.seed === undefined ? {} : { seed: Number(values.seed) }),
    })
    out.write(`${JSON.stringify({ ok: true, runs: Number(values.runs), ms: Date.now() - started })}\n`)
    return 0
  } catch (err) {
    out.write(`${(err as Error).message}\n`)
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
