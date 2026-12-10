import fs from 'node:fs'
import { parseLoadArgs, runLoad } from './generate.ts'
import type { Writer } from '../../tools/lib/process.ts'

/** usage: node bench/smtpgen/cli.ts port=2525 conns=50 msgs=100 size=2048 duration=10 procs=4 [pipe=1] [out=file] */
export async function main(argv: string[], out: Writer = process.stdout): Promise<number> {
  const { out: file, ...opt } = parseLoadArgs(argv)
  const result = JSON.stringify(await runLoad(opt), null, 1)
  if (file) fs.writeFileSync(file, result)
  out.write(`${result}\n`)
  return 0
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
