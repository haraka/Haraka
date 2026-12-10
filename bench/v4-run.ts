import { main } from './run.ts'
import { v3Target } from './lib/targets.ts'
import { v4Target } from './lib/v4.ts'

/** `node bench/v4-run.ts [bench/run.ts options]`: the bench with the v4 target filled in. */
export const run = (argv: string[]) => main(argv, process.stdout, { v3: () => v3Target(), v4: () => v4Target() })

if (import.meta.main) process.exitCode = await run(process.argv.slice(2))
