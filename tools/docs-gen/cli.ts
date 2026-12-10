import { type CliIo, main, SUITE_COMMANDS } from 'haraka/extension'
import { suite } from 'haraka-suite'
import { code, fence, GENERATED } from './markdown.ts'

/** The commands with a usage of their own; `haraka --help` gives the others one line each. */
export const COMMANDS: readonly string[] = ['-t', '-p', 'shaping', ...Object.keys({ ...suite.commands })]

/** What `haraka <args>` prints, with haraka-suite installed; a non-zero exit or any stderr output is an error. */
export async function helpText(args: readonly string[]): Promise<string> {
  const out: string[] = []
  const err: string[] = []
  const io: CliIo = { command: 'haraka', out: (t) => void out.push(t), err: (t) => void err.push(t), fetch }
  const code = await main(args, io, [suite])
  if (code !== 0 || err.length) throw new Error(`haraka ${args.join(' ')} exited ${String(code)}: ${err.join('')}`)
  return out.join('')
}

export async function cliPage(): Promise<string> {
  const sections = [
    '# CLI reference',
    GENERATED('the CLI usage texts (`--help`)'),
    `\`haraka\` runs haraka-suite's CLI when haraka-suite is installed (\`npx haraka\`); the \`haraka-suite\` bin takes the same arguments. These commands need haraka-suite: ${[...SUITE_COMMANDS].map(code).join(', ')}.`,
    '## haraka',
    fence(await helpText(['--help'])),
  ]
  for (const command of COMMANDS) sections.push(`## haraka ${command}`, fence(await helpText([command, '--help'])))
  return `${sections.join('\n\n')}\n`
}
