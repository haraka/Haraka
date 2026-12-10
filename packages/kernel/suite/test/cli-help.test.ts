import assert from 'node:assert/strict'
import { test } from 'node:test'
import { main, wantsHelp } from 'haraka/extension'
import { suiteCommands } from '../src/commands.ts'
import { suite } from '../src/index.ts'

const run = async (args: readonly string[]) => {
  const out: string[] = []
  const err: string[] = []
  const io = { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t), fetch }
  const code = await main(args, io, [suite])
  return { code, out: out.join(''), err: err.join('') }
}

// the CLI reference (npm run docs:gen) is these texts; the main usage sends the user to them
const COMMANDS = ['-t', '-p', 'shaping', ...Object.keys(suiteCommands)]

for (const command of COMMANDS) {
  for (const flag of ['--help', '-h']) {
    test(`haraka ${command} ${flag} prints its usage on stdout and exits 0`, async () => {
      const r = await run([command, flag])
      assert.deepEqual({ code: r.code, err: r.err }, { code: 0, err: '' })
      assert.match(r.out, new RegExp(`^usage: haraka ${command.replace(/^-/, '\\-')} `))
    })
  }
}

test('haraka auth help, as the main usage names it, prints the auth usage', async () => {
  for (const args of [
    ['auth', 'help'],
    ['auth', '-c', '.', 'help'],
  ]) {
    const r = await run(args)
    assert.deepEqual({ code: r.code, err: r.err }, { code: 0, err: '' })
    assert.match(r.out, /^usage: haraka auth -c <dir> <command>\n {2}user add /)
  }
})

test('the auth usage names the bin the user ran', async () => {
  const out: string[] = []
  const io = { command: 'haraka-suite', out: (t: string) => void out.push(t), err: () => undefined, fetch }
  assert.equal(await main(['auth', 'help'], io, [suite]), 0)
  assert.match(out.join(''), /^usage: haraka-suite auth -c <dir>/)
})

test('haraka shaping --help names both subcommands', async () => {
  const r = await run(['shaping', '--help'])
  assert.match(r.out, /shaping import kumo /)
  assert.match(r.out, /shaping classify /)
})

test('-h after -- is an argument, not a help request', () => {
  assert.equal(wantsHelp(['-t', 'x', '--', '-h']), false)
})
