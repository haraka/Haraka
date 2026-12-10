import path from 'node:path'
import { parseArgs } from 'node:util'
import { createConfigLoader } from '@haraka/config/schema'
import { BOUNCE_CATEGORIES, createLogger } from '@haraka/core'
import { classifyReply, loadBounceRules, parseReplyText } from '@haraka/outbound'
import type { CliIo } from './cli.ts'
import { configDirOf } from './config.ts'
import { usageFor } from './usage.ts'

export const CLASSIFY_SYNOPSIS = 'haraka shaping classify [-c <dir>] <reply text>'
const USAGE = `usage: ${CLASSIFY_SYNOPSIS}\n`

/**
 * `haraka shaping classify [-c <dir>] <reply text>`: the bounce category of one reply line (or a DSN
 * `Diagnostic-Code`), by the install's bounce rule packs and the shipped ones, as delivery would read it.
 */
export async function classifyCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { config: { type: 'string', short: 'c' } },
  })
  if (positionals.length === 0) {
    io.err(usageFor(io, USAGE))
    return 2
  }
  const dir = configDirOf(path.resolve(values.config ?? '.'))
  const log = createLogger({ sinks: [], level: 'emerg' }, { scope: 'config' })
  const loader = createConfigLoader({ kind: 'directory', dir, watch: false }, log)
  try {
    const rules = await loadBounceRules(loader)
    const { category, rule } = classifyReply(rules(), parseReplyText(positionals.join(' ')))
    io.out(`${category} (${rule ?? 'no rule'}): ${BOUNCE_CATEGORIES[category]}\n`)
    return 0
  } catch (err) {
    io.err(`haraka shaping classify: ${(err as Error).message}\n`)
    return 1
  } finally {
    await loader.close()
  }
}
