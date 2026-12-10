import { instances } from './lib/v3.ts'
import { v4Root, writeV4Instance } from './lib/v4.ts'

/** Writes one v4 instance per v3 plugin set under .work/bench-v4 (run `npm run bench:setup` first for bench/v3). */
export function setupV4(root = v4Root): string[] {
  return instances.map((inst) => writeV4Instance(inst, root))
}

if (import.meta.main) for (const dir of setupV4()) process.stdout.write(`v4 instance: ${dir}\n`)
